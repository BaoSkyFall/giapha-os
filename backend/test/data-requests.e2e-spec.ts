// additional_data_requests (plan 3e; AC 14/15) against giapha_test: member create/read-own
// (foreign -> 404), editor/admin approve/reject, approval applied in ONE transaction (rollback on a
// failing step), @NotifiesAiReload() on approve only. Telegram/SMS are unconfigured -> skipped.
import { ReloadNotifier } from '../src/ai/reload-notifier.service';
import { bootDomainApp, dbEnabled, type DomainApp, FX, send } from './domain-e2e.helper';
import { trackedSessions } from './session-cleanup.helper';

const PERSON = '10000000-0000-4000-8000-000000000005'; // has person_details_private
const NEW_CHILD_NAME = 'E2E Con Mới (data-request)';

(dbEnabled ? describe : describe.skip)('data-requests e2e (giapha_test)', () => {
  let d: DomainApp;
  const s = trackedSessions(() => d);
  let member: string;
  let editor: string;
  let admin: string;
  let personBefore: Record<string, unknown>;
  let privateBefore: { occupation: string | null; phone_number: string | null } | null;

  const cleanup = async () => {
    await d.prisma.additional_data_requests.deleteMany({ where: { person_id: PERSON } });
    await d.prisma.persons.deleteMany({ where: { full_name: NEW_CHILD_NAME } });
  };

  beforeAll(async () => {
    process.env.TELEGRAM_BOT_TOKEN = '';
    process.env.TELEGRAM_CHAT_ID = '';
    process.env.APPROVAL_SMS_ENABLED = 'false';
    process.env.ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE = '';
    d = await bootDomainApp();
    [member, editor, admin] = await Promise.all([s.cookie('member'), s.cookie('editor'), s.cookie('admin')]);
    await cleanup();
    personBefore = (await d.prisma.persons.findUniqueOrThrow({ where: { id: PERSON } })) as unknown as Record<string, unknown>;
    privateBefore = await d.prisma.person_details_private.findUnique({ where: { person_id: PERSON } });
  });

  afterAll(async () => {
    if (!d) return;
    await cleanup();
    await d.prisma.persons.update({
      where: { id: PERSON },
      data: { note: personBefore.note as string | null, birth_order: personBefore.birth_order as number | null },
    });
    if (privateBefore) {
      await d.prisma.person_details_private.update({
        where: { person_id: PERSON },
        data: { occupation: privateBefore.occupation, phone_number: privateBefore.phone_number },
      });
    }
    await s.cleanup();
    await d.app.close();
  });

  const submit = (cookie: string, body: unknown) => send(d, 'POST', '/v1/data-requests', cookie, body);

  it('validates submissions with the original Vietnamese messages', async () => {
    expect((await submit(admin, { personId: PERSON, personChanges: { note: 'x' } })).body).toEqual({
      error: 'Quản trị viên hãy cập nhật trực tiếp, không gửi yêu cầu.',
    });
    expect((await submit(member, {})).body).toEqual({ error: 'Thiếu personId.' });
    const missing = await submit(member, { personId: '10000000-0000-4000-8000-0000000000ff', personChanges: { note: 'x' } });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'Không tìm thấy thành viên được chọn.' });
    const noop = await submit(member, { personId: PERSON, personChanges: { full_name: personBefore.full_name } });
    expect(noop.status).toBe(400);
    expect(noop.body).toEqual({ error: 'Không có thay đổi hợp lệ để gửi.' });
    expect((await submit('', { personId: PERSON })).status).toBe(401);
  });

  let memberRequest: string;
  let editorRequest: string;

  it('member submits; payload/before_snapshot normalised; telegram skipped -> warning', async () => {
    const r = await submit(member, {
      personId: PERSON,
      personChanges: { note: '  Ghi chú E2E  ', birth_order: '2', full_name: personBefore.full_name, bogus: 1 },
      privateChanges: { occupation: 'Bác sĩ' },
      relationshipAdditions: [{ direction: 'child', targetNewPerson: { fullName: NEW_CHILD_NAME, gender: 'male', birthYear: '1990' } }],
      submitterNote: 'nhờ duyệt',
    });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({
      success: true,
      requestId: expect.any(String),
      warning: 'Telegram chưa được cấu hình. Hãy thiết lập TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID.',
    });
    memberRequest = r.body.requestId;
    const row = await d.prisma.additional_data_requests.findUniqueOrThrow({ where: { id: memberRequest } });
    expect(row).toMatchObject({ status: 'pending', submitted_by: FX.member, person_id: PERSON });
    expect(row.request_payload).toEqual({
      person_changes: { note: 'Ghi chú E2E', birth_order: 2 },
      private_changes: { occupation: 'Bác sĩ' },
      relationship_additions: [
        {
          target_person_id: null,
          target_person_name: NEW_CHILD_NAME,
          target_is_new: true,
          target_new_person: { full_name: NEW_CHILD_NAME, gender: 'male', birth_year: 1990, birth_date_text: null, note: null, is_in_law: false },
          direction: 'child',
          relationship_type: 'biological_child',
          person_a: PERSON,
          person_b: null,
          note: null,
        },
      ],
      submitter_note: 'nhờ duyệt',
    });
    expect(row.before_snapshot).toEqual({
      person_before: { note: personBefore.note ?? null, birth_order: personBefore.birth_order ?? null },
      private_before: { occupation: privateBefore?.occupation ?? null },
    });

    const e = await submit(editor, { personId: PERSON, personChanges: { note: 'đề xuất của editor' } });
    expect(e.status).toBe(201);
    editorRequest = e.body.requestId;
  });

  it('members read only their own requests; foreign -> 404', async () => {
    const mine = await send(d, 'GET', '/v1/data-requests', member);
    expect(mine.status).toBe(200);
    const ids = mine.body.requests.map((x: { id: string }) => x.id);
    expect(ids).toContain(memberRequest);
    expect(ids).not.toContain(editorRequest);
    expect(mine.body.requests.every((x: { submitted_by: string }) => x.submitted_by === FX.member)).toBe(true);

    const own = await send(d, 'GET', `/v1/data-requests/${memberRequest}`, member);
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({
      id: memberRequest,
      person_name: personBefore.full_name,
      submitter_name: 'Member Fixture',
      reviewer_name: null,
      request_payload: { submitter_note: 'nhờ duyệt' },
    });
    const foreign = await send(d, 'GET', `/v1/data-requests/${editorRequest}`, member);
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual({ error: 'Không tìm thấy yêu cầu.' });

    const all = await send(d, 'GET', '/v1/data-requests', editor);
    expect(all.body.requests.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([memberRequest, editorRequest]));
  });

  it('members cannot approve or reject', async () => {
    expect((await send(d, 'POST', `/v1/data-requests/${memberRequest}/approve`, member, {})).status).toBe(403);
    expect((await send(d, 'POST', `/v1/data-requests/${memberRequest}/reject`, member, {})).status).toBe(403);
  });

  it('approval failing mid-way rolls every write back (request stays pending)', async () => {
    const bad = await d.prisma.additional_data_requests.create({
      data: {
        person_id: PERSON,
        submitted_by: FX.member,
        request_payload: {
          person_changes: { note: 'phải rollback' },
          private_changes: { occupation: 'phải rollback' },
          relationship_additions: [
            {
              target_person_id: '10000000-0000-4000-8000-0000000000ee', // no such person -> FK failure
              target_person_name: 'X',
              target_is_new: false,
              target_new_person: null,
              direction: 'child',
              relationship_type: 'biological_child',
              person_a: PERSON,
              person_b: '10000000-0000-4000-8000-0000000000ee',
              note: null,
            },
          ],
          submitter_note: null,
        },
      },
    });
    const spy = jest.spyOn(d.app.get(ReloadNotifier), 'notify').mockImplementation(() => undefined);
    const r = await send(d, 'POST', `/v1/data-requests/${bad.id}/approve`, editor, {});
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/^Không thể áp dụng đề xuất quan hệ: /);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    const person = await d.prisma.persons.findUniqueOrThrow({ where: { id: PERSON } });
    expect(person.note).toBe(personBefore.note);
    const priv = await d.prisma.person_details_private.findUnique({ where: { person_id: PERSON } });
    expect(priv?.occupation).toBe(privateBefore?.occupation);
    expect((await d.prisma.additional_data_requests.findUniqueOrThrow({ where: { id: bad.id } })).status).toBe('pending');
    await d.prisma.additional_data_requests.delete({ where: { id: bad.id } });
  });

  it('editor approves: person, private details and new relative written; AI reload notified', async () => {
    const spy = jest.spyOn(d.app.get(ReloadNotifier), 'notify').mockImplementation(() => undefined);
    const r = await send(d, 'POST', `/v1/data-requests/${memberRequest}/approve`, editor, { decisionNote: ' ok ' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      success: true,
      status: 'approved',
      reviewedAt: expect.any(String),
      warning: 'Telegram: Telegram chưa được cấu hình. Hãy thiết lập TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID.',
    });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();

    const person = await d.prisma.persons.findUniqueOrThrow({ where: { id: PERSON } });
    expect(person).toMatchObject({ note: 'Ghi chú E2E', birth_order: 2 });
    expect((await d.prisma.person_details_private.findUniqueOrThrow({ where: { person_id: PERSON } })).occupation).toBe('Bác sĩ');
    const child = await d.prisma.persons.findFirstOrThrow({ where: { full_name: NEW_CHILD_NAME } });
    expect(child).toMatchObject({ gender: 'male', birth_year: 1990, is_in_law: false, is_deceased: false });
    expect(
      await d.prisma.relationships.count({ where: { type: 'biological_child', person_a: PERSON, person_b: child.id } }),
    ).toBe(1);
    const row = await d.prisma.additional_data_requests.findUniqueOrThrow({ where: { id: memberRequest } });
    expect(row).toMatchObject({ status: 'approved', decision_note: 'ok', reviewed_by: FX.editor });

    const again = await send(d, 'POST', `/v1/data-requests/${memberRequest}/approve`, admin, {});
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: 'Chỉ yêu cầu đang chờ duyệt mới có thể phê duyệt.' });
  });

  it('admin rejects: status only, no data writes, no AI reload', async () => {
    const spy = jest.spyOn(d.app.get(ReloadNotifier), 'notify');
    const r = await send(d, 'POST', `/v1/data-requests/${editorRequest}/reject`, admin, { decisionNote: 'trùng' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, status: 'rejected' });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect((await d.prisma.persons.findUniqueOrThrow({ where: { id: PERSON } })).note).toBe('Ghi chú E2E');
    const row = await d.prisma.additional_data_requests.findUniqueOrThrow({ where: { id: editorRequest } });
    expect(row).toMatchObject({ status: 'rejected', decision_note: 'trùng', reviewed_by: FX.admin });
    const again = await send(d, 'POST', `/v1/data-requests/${editorRequest}/reject`, editor, {});
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: 'Chỉ yêu cầu đang chờ duyệt mới có thể từ chối.' });
    const unknown = await send(d, 'POST', `/v1/data-requests/10000000-0000-4000-8000-0000000000aa/approve`, editor, {});
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: 'Không tìm thấy yêu cầu.' });
  });

  it('approval-SMS test is admin only and skipped when unconfigured', async () => {
    expect((await send(d, 'POST', '/v1/data-requests/sms-test', editor)).status).toBe(403);
    const r = await send(d, 'POST', '/v1/data-requests/sms-test', admin);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      success: true,
      warning: 'Chưa cấu hình số điện thoại SMS thử nghiệm. Hãy thiết lập ADDITIONAL_DATA_REQUEST_SMS_TEST_PHONE.',
    });
  });
});
