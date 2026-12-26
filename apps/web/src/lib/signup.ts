import {
  OnboardingDefaultsResponse,
  PilotCodeCheckResponse,
  SignupConfigResponse,
  type PilotCodeCheckInput,
} from '@repairos/contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch, isApiRequestError } from './api';

/**
 * Sprint 7 sign-up data (PB1, contract asks 3–4). The API's mode wins over any build value. If the config can't be
 * loaded the page falls back to open mode: the API still enforces a code in code mode (the sign-up answers
 * PILOT_CODE_INVALID, which brings the code step back).
 */
export const SIGNUP_CONFIG_PATH = '/api/public/signup-config';
export const PILOT_CODE_CHECK_PATH = '/api/pilot-codes/check';
export const ONBOARDING_DEFAULTS_PATH = '/api/onboarding/defaults';

export function useSignupConfig(enabled = true) {
  return useQuery({
    queryKey: ['public', 'signup-config'],
    queryFn: () => apiFetch(SIGNUP_CONFIG_PATH, SignupConfigResponse),
    enabled,
    staleTime: 5 * 60_000,
    retry: 1,
  });
}

export function checkPilotCode(input: PilotCodeCheckInput): Promise<PilotCodeCheckResponse> {
  return apiFetch(PILOT_CODE_CHECK_PATH, PilotCodeCheckResponse, { method: 'POST', json: input });
}

/** Onboarding: the country a pilot code reserved (U18). A 404 (API not deployed yet) means no lock. */
export function useOnboardingDefaults() {
  return useQuery({
    queryKey: ['onboarding', 'defaults'],
    queryFn: async () => {
      try {
        return await apiFetch(ONBOARDING_DEFAULTS_PATH, OnboardingDefaultsResponse);
      } catch (err) {
        if (isApiRequestError(err) && err.status === 404) return {};
        throw err;
      }
    },
    staleTime: Infinity,
    retry: 1,
  });
}

export type CodeProblem = 'invalid' | 'rate' | 'network';

export function codeProblemOf(err: unknown): CodeProblem {
  if (isApiRequestError(err) && err.status === 429) return 'rate';
  if (isApiRequestError(err) && (err.status === 400 || err.status === 404)) return 'invalid';
  return 'network';
}

export function welcomeDescription(terms: PilotCodeCheckResponse): string {
  return terms.complimentaryDays
    ? `Your shop is complimentary for ${terms.complimentaryDays} days.`
    : 'You get the 14-day free trial.';
}
