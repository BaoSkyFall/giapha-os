import { Injectable } from '@nestjs/common';
import type { profiles } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export const FALLBACK_BRANCH_OPTIONS = [
  'Phái Nhất - Chi Nhất',
  'Phái Nhất - Chi Hai',
  'Phái Nhất - Chi Ba',
  'Phái Nhất - Chi Tư',
  'Phái Nhất - Chi Năm',
  'Phái Nhì - Chi Nhất',
  'Phái Nhì - Chi Hai',
  'Phái Nhì - Chi Ba',
  'Phái Nhì - Chi Tư',
  'Phái Nhì - Chi Năm',
  'Phái Ba',
];
export const MAX_GENERATION = 15;

export const isAllowedBranch = (branch: string) => FALLBACK_BRANCH_OPTIONS.includes(branch);
export const isAllowedGeneration = (g: number) => Number.isInteger(g) && g >= 1 && g <= MAX_GENERATION;

/** frontend/utils/auth/profile.ts isMemberProfileComplete */
export const isMemberProfileComplete = (
  p: Pick<profiles, 'full_name' | 'birth_year' | 'branch' | 'generation'> | null | undefined,
): boolean =>
  !!p &&
  !!p.full_name?.trim() &&
  Number.isInteger(p.birth_year) &&
  (p.birth_year ?? 0) > 0 &&
  !!p.branch?.trim() &&
  Number.isInteger(p.generation) &&
  (p.generation ?? 0) > 0;

/**
 * Member finished onboarding but chose to fill branch/generation later: name and birth year
 * are set and the profile was submitted once (profile_completed_at), branch/generation empty.
 */
export const isMemberProfileDeferred = (
  p: Pick<profiles, 'full_name' | 'birth_year' | 'profile_completed_at'> | null | undefined,
): boolean =>
  !!p &&
  !!p.full_name?.trim() &&
  Number.isInteger(p.birth_year) &&
  (p.birth_year ?? 0) > 0 &&
  p.profile_completed_at != null;

/** `pc` claim: admins/editors never go through member onboarding. */
export const profileCompleteClaim = (p: profiles): boolean =>
  p.role !== 'member' || isMemberProfileComplete(p) || isMemberProfileDeferred(p);

export interface CompleteProfileInput {
  full_name: string;
  birth_year: number;
  birth_month: number | null;
  birth_day: number | null;
  branch: string | null;
  generation: number | null;
  address: string | null;
}

@Injectable()
export class ProfilesService {
  constructor(private readonly prisma: PrismaService) {}

  findById(id: string): Promise<profiles | null> {
    return this.prisma.profiles.findUnique({ where: { id } });
  }

  findByPhone(phoneNumber: string): Promise<profiles | null> {
    return this.prisma.profiles.findUnique({ where: { phone_number: phoneNumber } });
  }

  complete(id: string, input: CompleteProfileInput): Promise<profiles> {
    return this.prisma.profiles.update({
      where: { id },
      data: { ...input, profile_completed_at: new Date(), updated_at: new Date() },
    });
  }
}
