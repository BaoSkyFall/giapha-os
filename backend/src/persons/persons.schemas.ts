import { z } from 'zod';

const GENDERS = ['male', 'female', 'other'] as const;
const intOrNull = z.number().int().nullable();
const textOrNull = z.string().nullable();

/** Writable persons columns (MemberForm personData); name_search is generated and never written. */
export const personFieldsSchema = z
  .object({
    full_name: z.string({ required_error: 'Vui lòng nhập họ và tên.' }).trim().min(1, 'Vui lòng nhập họ và tên.'),
    gender: z.enum(GENDERS, { errorMap: () => ({ message: 'Giới tính không hợp lệ.' }) }),
    birth_year: intOrNull,
    birth_month: intOrNull,
    birth_day: intOrNull,
    death_year: intOrNull,
    death_month: intOrNull,
    death_day: intOrNull,
    is_deceased: z.boolean(),
    is_in_law: z.boolean(),
    birth_order: intOrNull,
    generation: intOrNull,
    branch: textOrNull,
    other_names: textOrNull,
    birth_date_text: textOrNull,
    death_date_text: textOrNull,
    avatar_url: textOrNull,
    note: textOrNull,
  })
  .strict();

export const privateFieldsSchema = z
  .object({
    phone_number: textOrNull,
    occupation: textOrNull,
    current_residence: textOrNull,
  })
  .partial()
  .strict();

export const createPersonSchema = personFieldsSchema
  .partial()
  .required({ full_name: true, gender: true })
  .extend({ private: privateFieldsSchema.optional() });

export const updatePersonSchema = personFieldsSchema
  .partial()
  .extend({ private: privateFieldsSchema.optional() });

export const bulkUpdateSchema = z.object({
  updates: z
    .array(
      z.object({
        id: z.string().uuid('Mã không hợp lệ.'),
        generation: intOrNull,
        birth_order: intOrNull,
      }),
    )
    .max(10000),
});

export const bulkChildrenSchema = z.object({
  children: z
    .array(
      z.object({
        name: z.string(),
        gender: z.enum(GENDERS, { errorMap: () => ({ message: 'Giới tính không hợp lệ.' }) }),
        birthYear: z.union([z.string(), z.number()]).optional(),
      }),
    )
    .max(100),
  spouseId: z.string().optional().nullable(),
});

export const quickSpouseSchema = z.object({
  full_name: z.string({ required_error: 'Vui lòng nhập tên Vợ/Chồng.' }).trim().min(1, 'Vui lòng nhập tên Vợ/Chồng.'),
  birth_year: z.union([z.string(), z.number()]).optional().nullable(),
  gender: z.enum(GENDERS).optional(),
  note: z.string().optional().nullable(),
});

export type PersonFields = z.infer<typeof personFieldsSchema>;
export type PrivateFields = z.infer<typeof privateFieldsSchema>;
