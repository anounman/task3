import type { DocumentType, ExpiryAnalysis, WorkPermitFields } from "../types";
import { parseDate } from "./expiry";

// Work-ELIGIBILITY is deliberately separate from authenticity/risk:
//   - eligibility  = is this a work-permit-type doc, is employment allowed,
//                    is it not expired, is the issue date not impossible?
//   - authenticity = could the document be fake / synthetic? (risk + HR review)
// A synthetic-but-internally-valid sample is still "eligible"; it just also
// warrants an authenticity/HR review. The two must not contaminate each other.

export type WorkEligibility = "eligible" | "not_eligible" | "needs_review";

export interface EligibilityResult {
  is_work_permit: boolean;
  employment_allowed: boolean | null; // null = could not determine from fields
  expired: boolean;
  future_issue_date: boolean;
  work_eligibility: WorkEligibility;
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

const EMPLOYMENT_ALLOWED = [
  /erwerbst[äa]tigkeit\s+gestattet/i,
  /besch[äa]ftigung\s+gestattet/i,
  /any employment/i,
  /self[-\s]?employment/i,
  /authoriz?ed to work/i,
  /permission to work/i,
  /employment permitted/i,
  /berechtigt/i,
  /blaue karte/i, // EU Blue Card inherently permits the stated employment
];

const EMPLOYMENT_FORBIDDEN = [
  /erwerbst[äa]tigkeit\s+nicht\s+gestattet/i,
  /besch[äa]ftigung\s+nicht\s+gestattet/i,
  /employment\s+not\s+permitted/i,
  /not\s+permitted\s+to\s+work/i,
  /not\s+authoriz?ed\s+to\s+work/i,
  /no\s+employment/i,
  /keine\s+erwerbst[äa]tigkeit/i,
];

/** Determine employment permission from the extracted fields (forbidden wins). */
function employmentAllowed(fields: WorkPermitFields): boolean | null {
  const haystack = [
    fields.permit_type,
    fields.residence_status,
    fields.employer_restrictions,
    fields.occupation_restrictions,
    fields.visa_category,
    fields.notes,
  ]
    .filter(Boolean)
    .join(" \n ");
  if (!haystack.trim()) return null;
  if (EMPLOYMENT_FORBIDDEN.some((re) => re.test(haystack))) return false;
  if (EMPLOYMENT_ALLOWED.some((re) => re.test(haystack))) return true;
  return null;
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
}): EligibilityResult {
  const now = args.now ?? new Date();
  const reasons: string[] = [];

  const is_work_permit = WORK_PERMIT_TYPES.includes(args.documentType);
  if (!is_work_permit) reasons.push(`${args.documentType} is not a work-permit-type document`);

  const allowed = employmentAllowed(args.fields);
  if (allowed === true) reasons.push("Employment is permitted by the document terms");
  else if (allowed === false) reasons.push("Document explicitly forbids employment");
  else reasons.push("Employment permission could not be confirmed from the extracted fields");

  const expired = args.expiry.expired === true;
  if (expired) reasons.push("Document is expired");

  const issue = parseDate(args.fields.issue_date ?? "");
  const future_issue_date = issue != null && issue.getTime() > now.getTime();
  if (future_issue_date) reasons.push("Issue date is in the future (impossible)");

  let work_eligibility: WorkEligibility;
  if (!is_work_permit) work_eligibility = "not_eligible";
  else if (expired) work_eligibility = "not_eligible";
  else if (allowed === false) work_eligibility = "not_eligible";
  else if (future_issue_date) work_eligibility = "needs_review";
  else if (allowed === null) work_eligibility = "needs_review";
  else work_eligibility = "eligible";

  return { is_work_permit, employment_allowed: allowed, expired, future_issue_date, work_eligibility, reasons };
}
