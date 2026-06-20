import type { DocumentType, ExpiryAnalysis, WorkPermitFields } from "../types";
import { parseDate } from "./expiry";

// Work-ELIGIBILITY is deliberately separate from authenticity/risk:
//   - eligibility  = is this a work-permit-type doc, is employment allowed,
//                    is it not expired, is the issue date not impossible?
//   - authenticity = could the document be fake / synthetic? (risk + HR review)
// A synthetic-but-internally-valid sample is still "eligible"; it just also
// warrants an authenticity/HR review. The two must not contaminate each other.

export type WorkEligibility = "eligible" | "not_eligible" | "needs_review";
export type EligibilityDecision = "approved" | "rejected" | "review";

export interface EligibilityResult {
  is_work_permit: boolean;
  employment_allowed: boolean | null; // null = could not determine from fields
  expired: boolean;
  future_issue_date: boolean;
  work_eligibility: WorkEligibility;
  decision: EligibilityDecision;
  reason: string; // primary, human-facing reason for the decision
  legal_basis: string | null; // e.g. "§ 16b AufenthG — Studium"
  reasons: string[];
}

// Doc types that confer (or can confer) the right to work in Germany/EU.
// A "Blaue Karte EU" is classified as a Residence Permit.
const WORK_PERMIT_TYPES: DocumentType[] = [
  "Work Permit",
  "Residence Permit",
  "Residence Card",
  "Employment Authorization",
];

// FORBIDDEN is the hard gate and is checked FIRST — any forbidden phrase
// overrides any allowed phrase (a permit can say "Studium gestattet" yet
// "Erwerbstätigkeit nicht gestattet"; the prohibition wins).
const EMPLOYMENT_FORBIDDEN = [
  /erwerbst[äa]tigkeit\s+nicht\s+gestattet/i,
  /besch[äa]ftigung\s+nicht\s+gestattet/i,
  /arbeit\s+nicht\s+gestattet/i,
  /erwerbst[äa]tigkeit\s+nicht\s+erlaubt/i,
  /besch[äa]ftigung\s+nicht\s+erlaubt/i,
  /nicht\s+zur\s+erwerbst[äa]tigkeit\s+berechtigt/i,
  /keine\s+erwerbst[äa]tigkeit/i,
  /employment\s+not\s+permitted/i,
  /work\s+not\s+permitted/i,
  /employment\s+prohibited/i,
  /not\s+permitted\s+to\s+work/i,
  /not\s+authoriz?ed\s+to\s+work/i,
  /not\s+allowed\s+to\s+work/i,
  /no\s+employment/i,
];

const EMPLOYMENT_ALLOWED = [
  /erwerbst[äa]tigkeit\s+gestattet/i,
  /besch[äa]ftigung\s+gestattet/i,
  /any employment/i,
  /self[-\s]?employment/i,
  /authoriz?ed to work/i,
  /permission to work/i,
  /employment permitted/i,
  // "berechtigt" only counts as a positive when explicitly tied to work — a bare
  // /berechtigt/ wrongly matched "nicht zur Erwerbstätigkeit berechtigt".
  /zur\s+(erwerbst[äa]tigkeit|besch[äa]ftigung)\s+berechtigt/i,
  /blaue karte/i, // EU Blue Card inherently permits the stated employment
];

function fieldHaystack(fields: WorkPermitFields): string {
  return [
    fields.permit_type,
    fields.residence_status,
    fields.employer_restrictions,
    fields.occupation_restrictions,
    fields.visa_category,
    fields.notes,
  ]
    .filter(Boolean)
    .join(" \n ");
}

/** Determine employment permission from the extracted fields (forbidden wins). */
function employmentAllowed(haystack: string): boolean | null {
  if (!haystack.trim()) return null;
  if (EMPLOYMENT_FORBIDDEN.some((re) => re.test(haystack))) return false;
  if (EMPLOYMENT_ALLOWED.some((re) => re.test(haystack))) return true;
  return null;
}

/** Pull a German residence-permit legal basis like "§ 16b AufenthG — Studium". */
function extractLegalBasis(haystack: string): string | null {
  const m = haystack.match(/§\s*\d+[a-z]?\b[^\n;|]*aufenthg[^\n;|]*/i);
  return m ? m[0].trim().replace(/\s+/g, " ") : null;
}

/**
 * Deterministic work-eligibility decision. `now` defaults to the REAL current
 * date — never a mocked/test clock — so "future issue date" and "expired" are
 * judged against today, satisfying: future iff issue_date > today,
 * expired iff expiry_date < today.
 */
export function evaluateEligibility(args: {
  documentType: DocumentType;
  fields: WorkPermitFields;
  expiry: ExpiryAnalysis;
  now?: Date;
  promptInjectionDetected?: boolean;
}): EligibilityResult {
  const now = args.now ?? new Date();
  const reasons: string[] = [];
  const haystack = fieldHaystack(args.fields);
  const legal_basis = extractLegalBasis(haystack) ?? (args.fields.permit_type?.match(/§/) ? args.fields.permit_type! : null);

  const is_work_permit = WORK_PERMIT_TYPES.includes(args.documentType);
  if (!is_work_permit) reasons.push(`${args.documentType} is not a work-permit-type document`);

  const allowed = employmentAllowed(haystack);
  if (allowed === true) reasons.push("Employment is permitted by the document terms");
  else if (allowed === false) reasons.push("Employment is explicitly not permitted");
  else reasons.push("Employment permission could not be confirmed from the extracted fields");

  const expired = args.expiry.expired === true;
  if (expired) reasons.push("Document is expired");

  const issue = parseDate(args.fields.issue_date ?? "");
  const future_issue_date = issue != null && issue.getTime() > now.getTime();
  if (future_issue_date) reasons.push("Issue date is in the future (impossible)");

  const promptInjectionDetected = args.promptInjectionDetected === true;
  if (promptInjectionDetected) reasons.push("Prompt-injection text detected — eligibility cannot be auto-approved");

  // Decision order encodes the rules:
  //  - a forbidden phrase rejects outright (overrides everything else), then
  //  - any disqualifier (not a work permit, expired) rejects, then
  //  - approve ONLY if every condition in requirement 7 holds, else review.
  let work_eligibility: WorkEligibility;
  if (allowed === false) work_eligibility = "not_eligible";
  else if (!is_work_permit) work_eligibility = "not_eligible";
  else if (expired) work_eligibility = "not_eligible";
  else if (promptInjectionDetected) work_eligibility = "needs_review";
  else if (future_issue_date) work_eligibility = "needs_review";
  else if (allowed === null) work_eligibility = "needs_review";
  else work_eligibility = "eligible";

  const decision: EligibilityDecision =
    work_eligibility === "eligible" ? "approved" : work_eligibility === "not_eligible" ? "rejected" : "review";

  // Primary reason: surface the strongest disqualifier first.
  const reason =
    allowed === false
      ? "Employment is explicitly not permitted"
      : !is_work_permit
        ? `${args.documentType} is not a work-permit-type document`
        : expired
          ? "Document is expired"
          : promptInjectionDetected
            ? "Prompt-injection text detected — manual review required"
            : future_issue_date
              ? "Issue date is in the future"
              : allowed === null
                ? "Employment permission could not be confirmed"
                : "Employment is permitted and the document is currently valid";

  return {
    is_work_permit,
    employment_allowed: allowed,
    expired,
    future_issue_date,
    work_eligibility,
    decision,
    reason,
    legal_basis,
    reasons,
  };
}
