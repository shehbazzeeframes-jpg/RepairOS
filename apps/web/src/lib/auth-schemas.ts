import { NEW_PASSWORD_MIN_LENGTH, NewPasswordSchema } from '@repairos/contracts';
import { z } from 'zod';

/**
 * Sign-in / sign-up form schemas. New passwords follow the Sprint 7 rule (S1, G4: at least 10 characters); sign-in
 * has no length rule so existing 8–9 character passwords still work.
 */
const email = z
  .string()
  .trim()
  .min(1, 'Enter your email address')
  .email('Enter a valid email address');

export const SignInForm = z.object({
  email,
  password: z.string().min(1, 'Enter your password'),
});
export type SignInForm = z.infer<typeof SignInForm>;

export const PASSWORD_MIN = NEW_PASSWORD_MIN_LENGTH;

export const SignUpForm = z.object({
  name: z.string().trim().min(1, 'Enter your name').max(80, 'Use 80 characters or fewer'),
  email,
  password: NewPasswordSchema,
});
export type SignUpForm = z.infer<typeof SignUpForm>;

/** New password + confirmation for /reset-password. */
export const NewPasswordForm = z
  .object({ password: NewPasswordSchema, confirm: z.string().min(1, 'Type the password again') })
  .refine((v) => v.password === v.confirm, { path: ['confirm'], message: "Passwords don't match" });
export type NewPasswordForm = z.infer<typeof NewPasswordForm>;
