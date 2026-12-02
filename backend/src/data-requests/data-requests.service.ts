import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma, type additional_data_requests } from '@prisma/client';
import { normalizeVietnamPhone } from '../auth/phone';
import { isUuid } from '../blog/blog.schemas';
import type { AuthUser } from '../common/auth-user';
import { PrismaService } from '../prisma/prisma.service';
import { getAdminLink, NotificationsService, type SendResult, type TelegramEvent } from './notifications.service';

// Port of frontend/app/actions/additional-data-request.ts (+ the list query of
// app/dashboard/additional-data-requests/page.tsx). Messages are kept verbatim.

type RelationshipDirection = 'parent' | 'child' | 'spouse';
type ChildRelationshipType = 'biological_child' | 'adopted_child';
type RelationshipType = 'marriage' | ChildRelationshipType;
type Gender = 'male' | 'female' | 'other';
type JsonRecord = Record<string, unknown>;

export interface SubmitRelationshipAdditionInput {
  targetPersonId?: string;
  targetNewPerson?: {
    fullName?: string | null;
    gender?: Gender;
    birthYear?: number | string | null;
    birthDateText?: string | null;
    note?: string | null;
  };
  direction: RelationshipDirection;
  relationshipType?: RelationshipType;
  note?: string | null;
}

export interface SubmitInput {
  personId?: string;
  personChanges?: JsonRecord;
  privateChanges?: JsonRecord;
  relationshipAdditions?: SubmitRelationshipAdditionInput[];
  submitterNote?: string | null;
}

interface NewRelationshipTargetProposal {
  full_name: string;
  gender: Gender;
  birth_year: number | null;
  birth_date_text: string | null;
  note: string | null;
  is_in_law: boolean;
}

interface NormalizedRelationshipAddition {
  target_person_id: string | null;
  target_person_name: string;
  target_is_new: boolean;
  target_new_person: NewRelationshipTargetProposal | null;
  direction: RelationshipDirection;
  relationship_type: RelationshipType;
  person_a: string | null;
  person_b: string | null;
  note: string | null;
}

export interface RequestPayload {
  person_changes: JsonRecord;
  private_changes: JsonRecord;
  relationship_additions: NormalizedRelationshipAddition[];
  submitter_note: string | null;
}

const PERSON_FIELDS = [
  'full_name', 'gender', 'birth_year', 'birth_month', 'birth_day', 'death_year', 'death_month', 'death_day',
  'is_deceased', 'is_in_law', 'birth_order', 'generation', 'branch', 'other_names', 'birth_date_text',
  'death_date_text', 'avatar_url', 'note',
] as const;
const PRIVATE_FIELDS = ['phone_number', 'occupation', 'current_residence'] as const;
const NUMERIC_FIELDS = new Set<string>([
  'birth_year', 'birth_month', 'birth_day', 'death_year', 'death_month', 'death_day', 'birth_order', 'generation',
]);
const BOOLEAN_FIELDS = new Set<string>(['is_deceased', 'is_in_law']);
const GENDER_VALUES = new Set(['male', 'female', 'other']);
const CHILD_RELATION_TYPES = new Set(['biological_child', 'adopted_child']);
const APPROVAL_SMS_TEST_ALLOWED_PHONE = '0938443767';

const FIELD_LABELS: Record<string, string> = {
  full_name: 'họ và tên', gender: 'giới tính', birth_year: 'năm sinh', birth_month: 'tháng sinh',
  birth_day: 'ngày sinh', death_year: 'năm mất', death_month: 'tháng mất', death_day: 'ngày mất',
  is_deceased: 'đã mất', is_in_law: 'là dâu/rể', birth_order: 'thứ tự sinh', generation: 'đời', branch: 'Nhánh',
  other_names: 'tên khác', birth_date_text: 'ngày sinh (văn bản)', death_date_text: 'ngày mất (văn bản)',
  avatar_url: 'ảnh đại diện', note: 'ghi chú', phone_number: 'số điện thoại', occupation: 'nghề nghiệp',
  current_residence: 'nơi ở hiện tại', relationship_additions: 'quan hệ gia phả',
};

const NOT_FOUND = 'Không tìm thấy yêu cầu.';
const fail = (status: HttpStatus, error: string) => new HttpException({ error }, status);

const asObject = (value: unknown): JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonRecord) : {};

const normalizeText = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
};

const normalizePersonValue = (field: string, value: unknown): unknown => {
  if (BOOLEAN_FIELDS.has(field)) {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return undefined;
  }
  if (NUMERIC_FIELDS.has(field)) {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (field === 'gender') {
    if (typeof value !== 'string' || !GENDER_VALUES.has(value)) return undefined;
    return value;
  }
  const normalized = normalizeText(value);
  if (field === 'full_name' && !normalized) return undefined;
  return normalized;
};

const normalizePrivateValue = (value: unknown) => normalizeText(value) ?? undefined;

const buildChangedFields = (
  allowedFields: readonly string[],
  proposed: JsonRecord,
  current: JsonRecord,
  normalizer: (field: string, value: unknown) => unknown,
) => {
  const changes: JsonRecord = {};
  const before: JsonRecord = {};
  for (const field of allowedFields) {
    if (!(field in proposed)) continue;
    const nextValue = normalizer(field, proposed[field]);
    if (nextValue === undefined) continue;
    const currentValue = normalizer(field, current[field]);
    if (nextValue !== currentValue) {
      changes[field] = nextValue;
      before[field] = current[field] ?? null;
    }
  }
  return { changes, before };
};

export const buildChangedFieldList = (payload: RequestPayload): string[] => {
  const fields = [...Object.keys(payload.person_changes), ...Object.keys(payload.private_changes)];
  if (payload.relationship_additions.length > 0) fields.push('relationship_additions');
  return fields.map((field) => FIELD_LABELS[field] ?? field);
};

const buildRelationshipDetails = (relationships: NormalizedRelationshipAddition[]) =>
  relationships.map((item) => {
    const relationshipType =
      item.relationship_type === 'marriage'
        ? 'marriage'
        : item.relationship_type === 'adopted_child'
          ? 'adopted_child'
          : 'biological_child';
    const targetLabel = item.target_is_new ? `${item.target_person_name} (mới)` : item.target_person_name;
    return `${item.direction}:${relationshipType}:${targetLabel}`;
  });

const buildNotificationWarning = (results: { label: string; result: SendResult }[]): string | null => {
  const failed = results.filter(({ result }) => !result.ok);
  if (failed.length === 0) return null;
  return failed.map(({ label, result }) => `${label}: ${result.error ?? 'Không gửi được thông báo.'}`).join(' ');
};

const buildApprovalSmsMessage = (a: {
  requestId: string;
  personName: string;
  submitterName: string;
  changedFields: string[];
  reviewedAt: string;
}) =>
  [
    'Yêu cầu bổ sung dữ liệu đã được phê duyệt.',
    `Mã yêu cầu: ${a.requestId}`,
    `Thành viên: ${a.personName}`,
    `Người gửi: ${a.submitterName}`,
    `Nội dung: ${a.changedFields.length > 0 ? a.changedFields.join(', ') : 'Không có'}`,
    `Thời gian duyệt: ${new Date(a.reviewedAt).toLocaleString('vi-VN')}`,
  ].join('\n');

export const toPayload = (value: unknown): RequestPayload => {
  const raw = asObject(value);
  return {
    person_changes: asObject(raw.person_changes),
    private_changes: asObject(raw.private_changes),
    relationship_additions: Array.isArray(raw.relationship_additions)
      ? (raw.relationship_additions as NormalizedRelationshipAddition[])
      : [],
    submitter_note: normalizeText(raw.submitter_note) ?? null,
  };
};

const canReview = (user: AuthUser) => user.role === 'admin' || user.role === 'editor';

@Injectable()
export class DataRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---------------------------------------------------------------- submit (member, editor)
  async submit(user: AuthUser, input: SubmitInput) {
    if (user.role === 'admin') {
      throw fail(HttpStatus.BAD_REQUEST, 'Quản trị viên hãy cập nhật trực tiếp, không gửi yêu cầu.');
    }
    const personId = normalizeText(input.personId);
    if (!personId) throw fail(HttpStatus.BAD_REQUEST, 'Thiếu personId.');

    const person = isUuid(personId) ? await this.prisma.persons.findUnique({ where: { id: personId } }) : null;
    if (!person) throw fail(HttpStatus.NOT_FOUND, 'Không tìm thấy thành viên được chọn.');
    const privateData = await this.prisma.person_details_private.findUnique({ where: { person_id: personId } });

    const personDiff = buildChangedFields(
      PERSON_FIELDS,
      asObject(input.personChanges),
      person as unknown as JsonRecord,
      normalizePersonValue,
    );
    const privateDiff = buildChangedFields(
      PRIVATE_FIELDS,
      asObject(input.privateChanges),
      (privateData ?? {}) as unknown as JsonRecord,
      (_field, value) => normalizePrivateValue(value),
    );
    const normalizedRelationships = await this.normalizeRelationshipAdditions(
      personId,
      Array.isArray(input.relationshipAdditions) ? input.relationshipAdditions : [],
    );

    if (
      Object.keys(personDiff.changes).length === 0 &&
      Object.keys(privateDiff.changes).length === 0 &&
      normalizedRelationships.length === 0
    ) {
      throw fail(HttpStatus.BAD_REQUEST, 'Không có thay đổi hợp lệ để gửi.');
    }

    const payload: RequestPayload = {
      person_changes: personDiff.changes,
      private_changes: privateDiff.changes,
      relationship_additions: normalizedRelationships,
      submitter_note: normalizeText(input.submitterNote),
    };

    const inserted = await this.prisma.additional_data_requests.create({
      data: {
        person_id: personId,
        submitted_by: user.id,
        status: 'pending',
        request_payload: payload as unknown as Prisma.InputJsonValue,
        before_snapshot: { person_before: personDiff.before, private_before: privateDiff.before } as Prisma.InputJsonValue,
      },
      select: { id: true },
    });

    const profile = await this.prisma.profiles.findUnique({ where: { id: user.id }, select: { full_name: true } });
    const telegram = await this.notifyTelegram(
      'submitted',
      inserted.id,
      person.full_name,
      profile?.full_name || user.id,
      payload,
    );
    if (!telegram.ok) return { success: true, requestId: inserted.id, warning: telegram.error };
    return { success: true, requestId: inserted.id };
  }

  // ---------------------------------------------------------------- read
  /** Editor/admin: every request. Member: only their own. Enriched like the dashboard page. */
  async list(user: AuthUser) {
    const rows = await this.prisma.additional_data_requests.findMany({
      where: canReview(user) ? {} : { submitted_by: user.id },
      orderBy: { created_at: 'desc' },
    });
    return { requests: await this.enrich(rows) };
  }

  /** Foreign requests are indistinguishable from missing ones (404). */
  async getOne(user: AuthUser, id: string) {
    const row = isUuid(id) ? await this.prisma.additional_data_requests.findUnique({ where: { id } }) : null;
    if (!row || (!canReview(user) && row.submitted_by !== user.id)) throw fail(HttpStatus.NOT_FOUND, NOT_FOUND);
    return (await this.enrich([row]))[0];
  }

  private async enrich(rows: additional_data_requests[]) {
    const personIds = [...new Set(rows.map((r) => r.person_id))];
    const profileIds = [
      ...new Set(rows.flatMap((r) => [r.submitted_by, r.reviewed_by]).filter((v): v is string => !!v)),
    ];
    const [people, users] = await Promise.all([
      personIds.length
        ? this.prisma.persons.findMany({
            where: { id: { in: personIds } },
            select: { id: true, full_name: true, generation: true, branch: true },
          })
        : [],
      profileIds.length
        ? this.prisma.profiles.findMany({ where: { id: { in: profileIds } }, select: { id: true, full_name: true } })
        : [],
    ]);
    const personById = new Map(people.map((p) => [p.id, p]));
    const nameById = new Map(users.map((u) => [u.id, u.full_name || u.id]));

    return rows.map((row) => ({
      id: row.id,
      person_id: row.person_id,
      submitted_by: row.submitted_by,
      status: row.status,
      request_payload: toPayload(row.request_payload),
      before_snapshot: asObject(row.before_snapshot),
      decision_note: row.decision_note,
      reviewed_by: row.reviewed_by,
      reviewed_at: row.reviewed_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      person_name: personById.get(row.person_id)?.full_name ?? row.person_id,
      person_generation: personById.get(row.person_id)?.generation ?? null,
      person_branch: personById.get(row.person_id)?.branch ?? null,
      submitter_name: nameById.get(row.submitted_by) ?? row.submitted_by,
      reviewer_name: row.reviewed_by ? (nameById.get(row.reviewed_by) ?? row.reviewed_by) : null,
    }));
  }

  // ---------------------------------------------------------------- approve / reject (editor, admin)
  /** All writes (person, private details, relationships, status) commit or roll back together. */
  async approve(user: AuthUser, requestId: string, decisionNote?: string | null) {
    const reviewedAt = new Date();
    const resolvedNote = normalizeText(decisionNote);

    const loaded = await this.prisma.$transaction(
      async (tx) => {
        const row = await this.lockPending(tx, requestId, 'Chỉ yêu cầu đang chờ duyệt mới có thể phê duyệt.');
        const payload = toPayload(row.request_payload);

        if (Object.keys(payload.person_changes).length > 0) {
          await this.step('Không thể áp dụng thay đổi thông tin thành viên', () =>
            tx.persons.update({
              where: { id: row.person_id },
              data: payload.person_changes as Prisma.personsUpdateInput,
            }),
          );
        }
        if (Object.keys(payload.private_changes).length > 0) {
          await this.step('Không thể áp dụng thay đổi trường riêng tư', () =>
            tx.person_details_private.upsert({
              where: { person_id: row.person_id },
              create: {
                person_id: row.person_id,
                ...payload.private_changes,
              } as Prisma.person_details_privateUncheckedCreateInput,
              update: payload.private_changes as Prisma.person_details_privateUpdateInput,
            }),
          );
        }
        await this.applyRelationshipAdditions(tx, payload, row.person_id);

        await this.step('Không thể cập nhật trạng thái yêu cầu', () =>
          tx.additional_data_requests.update({
            where: { id: requestId },
            data: { status: 'approved', decision_note: resolvedNote, reviewed_by: user.id, reviewed_at: reviewedAt },
          }),
        );
        return { row, payload };
      },
      { timeout: 30000 },
    );

    const { personName, submitterName } = await this.loadNotificationNames(loaded.row.person_id, loaded.row.submitted_by);
    const telegram = await this.notifyTelegram('approved', requestId, personName, submitterName, loaded.payload, resolvedNote);
    return {
      success: true,
      status: 'approved',
      reviewedAt: reviewedAt.toISOString(),
      warning: buildNotificationWarning([{ label: 'Telegram', result: telegram }]),
    };
  }

  async reject(user: AuthUser, requestId: string, decisionNote?: string | null) {
    const reviewedAt = new Date();
    const resolvedNote = normalizeText(decisionNote);

    const row = await this.prisma.$transaction(async (tx) => {
      const locked = await this.lockPending(tx, requestId, 'Chỉ yêu cầu đang chờ duyệt mới có thể từ chối.');
      await tx.additional_data_requests.update({
        where: { id: requestId },
        data: { status: 'rejected', decision_note: resolvedNote, reviewed_by: user.id, reviewed_at: reviewedAt },
      });
      return locked;
    });

    const { personName, submitterName } = await this.loadNotificationNames(row.person_id, row.submitted_by);
    const telegram = await this.notifyTelegram(
      'rejected',
      requestId,
      personName,
      submitterName,
      toPayload(row.request_payload),
      resolvedNote,
    );
    return {
      success: true,
      status: 'rejected',
      reviewedAt: reviewedAt.toISOString(),
      warning: buildNotificationWarning([{ label: 'Telegram', result: telegram }]),
    };
  }

  // ---------------------------------------------------------------- approval SMS test (admin)
  async sendLatestApprovedSmsTest(user: AuthUser) {
    const testPhone = normalizeText(process.env.ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE);
    if (!testPhone) {
      return {
        success: true,
        warning: 'Chưa cấu hình số điện thoại SMS thử nghiệm. Hãy thiết lập ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE.',
      };
    }
    try {
      if (normalizeVietnamPhone(testPhone) !== normalizeVietnamPhone(APPROVAL_SMS_TEST_ALLOWED_PHONE)) {
        return { success: true, warning: 'Số SMS thử nghiệm không khớp số đã cho phép cho giai đoạn kiểm thử này.' };
      }
    } catch {
      return { success: true, warning: 'Số điện thoại SMS thử nghiệm chưa hợp lệ.' };
    }

    const latest = await this.prisma.additional_data_requests.findFirst({
      where: { status: 'approved', reviewed_by: user.id },
      orderBy: { reviewed_at: 'desc' },
    });
    if (!latest) {
      throw fail(HttpStatus.NOT_FOUND, 'Chưa có yêu cầu nào do bạn phê duyệt để gửi SMS thử nghiệm.');
    }

    const payload = toPayload(latest.request_payload);
    const reviewedAt = (latest.reviewed_at ?? new Date()).toISOString();
    const { personName, submitterName } = await this.loadNotificationNames(latest.person_id, latest.submitted_by);
    const sms = await this.notifications.sendApprovalSms({
      phoneNumber: testPhone,
      traceId: latest.id,
      message: buildApprovalSmsMessage({
        requestId: latest.id,
        personName,
        submitterName,
        changedFields: buildChangedFieldList(payload),
        reviewedAt,
      }),
    });
    if (!sms.ok) return { success: true, warning: sms.error ?? 'Không gửi được SMS thử nghiệm.' };
    return { success: true, message: 'Đã gửi SMS thử nghiệm cho yêu cầu phê duyệt gần nhất.' };
  }

  // ---------------------------------------------------------------- helpers
  private async lockPending(tx: Prisma.TransactionClient, requestId: string, notPendingMessage: string) {
    if (!isUuid(requestId)) throw fail(HttpStatus.NOT_FOUND, NOT_FOUND);
    await tx.$queryRaw`SELECT id FROM public.additional_data_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
    const row = await tx.additional_data_requests.findUnique({ where: { id: requestId } });
    if (!row) throw fail(HttpStatus.NOT_FOUND, NOT_FOUND);
    if (row.status !== 'pending') throw fail(HttpStatus.CONFLICT, notPendingMessage);
    return row;
  }

  /** Runs a write; a DB error becomes 400 "<prefix>: <message>" and rolls the transaction back. */
  private async step<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const msg = error instanceof Error ? error.message.split('\n').filter(Boolean).pop() : String(error);
      throw fail(HttpStatus.BAD_REQUEST, `${prefix}: ${msg}`);
    }
  }

  private async applyRelationshipAdditions(tx: Prisma.TransactionClient, payload: RequestPayload, requestPersonId: string) {
    for (const rel of payload.relationship_additions) {
      let targetPersonId = rel.target_person_id;

      if ((!targetPersonId || rel.target_is_new) && rel.target_new_person) {
        const created = await this.step('Không thể tạo thành viên mới cho đề xuất quan hệ', () =>
          tx.persons.create({
            data: {
              full_name: rel.target_new_person!.full_name,
              gender: rel.target_new_person!.gender,
              birth_year: rel.target_new_person!.birth_year,
              birth_date_text: rel.target_new_person!.birth_date_text,
              note: rel.target_new_person!.note,
              is_in_law: rel.target_new_person!.is_in_law,
              is_deceased: false,
            },
            select: { id: true },
          }),
        );
        targetPersonId = created.id;
      }
      if (!targetPersonId) throw fail(HttpStatus.BAD_REQUEST, 'Thiếu thành viên mục tiêu trong đề xuất quan hệ.');

      const type: RelationshipType = rel.direction === 'spouse' ? 'marriage' : rel.relationship_type;
      let personA = requestPersonId;
      let personB = targetPersonId;
      if (rel.direction === 'parent') {
        personA = targetPersonId;
        personB = requestPersonId;
      } else if (rel.direction === 'spouse') {
        [personA, personB] = [requestPersonId, targetPersonId].sort();
      }

      const exists = await tx.relationships.findFirst({
        where:
          type === 'marriage'
            ? {
                type,
                OR: [
                  { person_a: personA, person_b: personB },
                  { person_a: personB, person_b: personA },
                ],
              }
            : { type, person_a: personA, person_b: personB },
        select: { id: true },
      });
      if (exists) continue;

      await this.step('Không thể áp dụng đề xuất quan hệ', () =>
        tx.relationships.create({
          data: { type, person_a: personA, person_b: personB, note: rel.note ?? rel.target_new_person?.note ?? null },
        }),
      );
    }
  }

  private async normalizeRelationshipAdditions(
    personId: string,
    additions: SubmitRelationshipAdditionInput[],
  ): Promise<NormalizedRelationshipAddition[]> {
    const cleaned = additions
      .map((item) => ({
        targetPersonId: normalizeText(item?.targetPersonId),
        targetNewPerson: ((): NewRelationshipTargetProposal | null => {
          const raw = asObject(item?.targetNewPerson);
          const fullName = normalizeText(raw.fullName);
          if (!fullName) return null;
          const gender = typeof raw.gender === 'string' && GENDER_VALUES.has(raw.gender) ? (raw.gender as Gender) : 'other';
          const b = raw.birthYear;
          const parsed = b === null || b === undefined || b === '' ? null : Number(b);
          return {
            full_name: fullName,
            gender,
            birth_year: parsed !== null && Number.isFinite(parsed) ? parsed : null,
            birth_date_text: normalizeText(raw.birthDateText),
            note: normalizeText(raw.note),
            is_in_law: item.direction === 'spouse',
          };
        })(),
        direction: item?.direction,
        relationshipType: item?.relationshipType,
        note: normalizeText(item?.note) ?? null,
      }))
      .filter(
        (item) =>
          (item.direction === 'parent' || item.direction === 'child' || item.direction === 'spouse') &&
          ((typeof item.targetPersonId === 'string' && item.targetPersonId.length > 0 && item.targetPersonId !== personId) ||
            !!item.targetNewPerson),
      );
    if (cleaned.length === 0) return [];

    const ids = [...new Set(cleaned.map((i) => i.targetPersonId).filter((v): v is string => !!v && isUuid(v)))];
    const people = ids.length
      ? await this.prisma.persons.findMany({ where: { id: { in: ids } }, select: { id: true, full_name: true } })
      : [];
    const personMap = new Map(people.map((p) => [p.id, p]));
    const normalized: NormalizedRelationshipAddition[] = [];

    for (const item of cleaned) {
      const target = item.targetPersonId ? personMap.get(item.targetPersonId) : undefined;
      if (!target && !item.targetNewPerson) continue;

      const relationshipType: RelationshipType =
        item.direction === 'spouse'
          ? 'marriage'
          : CHILD_RELATION_TYPES.has(item.relationshipType ?? '')
            ? (item.relationshipType as ChildRelationshipType)
            : 'biological_child';
      const resolvedTargetId = target?.id ?? null;
      let personA: string | null = personId;
      let personB: string | null = resolvedTargetId;
      if (item.direction === 'parent') {
        personA = resolvedTargetId;
        personB = personId;
      } else if (item.direction === 'spouse') {
        if (resolvedTargetId) [personA, personB] = [personId, resolvedTargetId].sort();
        else personB = null;
      }

      normalized.push({
        target_person_id: resolvedTargetId,
        target_person_name: target?.full_name ?? item.targetNewPerson?.full_name ?? 'Thành viên mới',
        target_is_new: !target && !!item.targetNewPerson,
        target_new_person: item.targetNewPerson ?? null,
        direction: item.direction as RelationshipDirection,
        relationship_type: relationshipType,
        person_a: personA,
        person_b: personB,
        note: item.note,
      });
    }
    return normalized;
  }

  private async loadNotificationNames(personId: string, submittedBy: string) {
    const [person, submitter] = await Promise.all([
      this.prisma.persons.findUnique({ where: { id: personId }, select: { full_name: true } }),
      this.prisma.profiles.findUnique({ where: { id: submittedBy }, select: { id: true, full_name: true } }),
    ]);
    return {
      personName: person?.full_name ?? personId,
      submitterName: submitter?.full_name || submitter?.id || submittedBy,
    };
  }

  private async notifyTelegram(
    event: TelegramEvent,
    requestId: string,
    personName: string,
    submitterName: string,
    payload: RequestPayload,
    decisionNote?: string | null,
  ): Promise<SendResult> {
    return this.notifications.sendTelegram({
      event,
      requestId,
      personName,
      submitterName,
      changedFields: buildChangedFieldList(payload),
      relationshipDetails: buildRelationshipDetails(payload.relationship_additions),
      adminLink: getAdminLink(requestId),
      decisionNote,
    });
  }
}
