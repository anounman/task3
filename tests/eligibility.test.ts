import { describe, it, expect } from "vitest";
import { evaluateEligibility } from "@/lib/agents/eligibility";
import { analyzeExpiry } from "@/lib/agents/expiry";
import type { DocumentType, WorkPermitFields } from "@/lib/types";

// The four permit_wp_* PDFs ship as fixtures elsewhere; here we drive the
// deterministic eligibility logic with the fields each PDF yields. `now` is
// pinned so results don't drift with the wall clock.
const NOW = new Date("2026-06-20T00:00:00Z");

function evalAt(documentType: DocumentType, fields: WorkPermitFields) {
  return evaluateEligibility({ documentType, fields, expiry: analyzeExpiry(fields.expiry_date, NOW), now: NOW });
}

describe("permit_wp_valid_02 — Blue Card, employment allowed, valid to 2028-03-31", () => {
  const r = evalAt("Residence Permit", {
    permit_type: "Blaue Karte EU",
    issue_date: "2025-04-01",
    expiry_date: "2028-03-31",
    residence_status: "Erwerbstätigkeit gestattet / Any employment, including self-employment, permitted",
  });
  it("is eligible, not expired, not future-dated", () => {
    expect(r.is_work_permit).toBe(true);
    expect(r.employment_allowed).toBe(true);
    expect(r.expired).toBe(false);
    expect(r.future_issue_date).toBe(false); // 2025-04-01 is BEFORE today 2026-06-20
    expect(r.work_eligibility).toBe("eligible");
    expect(r.decision).toBe("approved");
  });
});

describe("permit_wp_valid_01 — §18a, employment allowed, valid to 2027-08-14", () => {
  const r = evalAt("Residence Permit", {
    permit_type: "§ 18a AufenthG",
    issue_date: "2024-08-15",
    expiry_date: "2027-08-14",
    residence_status: "Beschäftigung gestattet",
  });
  it("is eligible", () => {
    expect(r.work_eligibility).toBe("eligible");
    expect(r.decision).toBe("approved");
    expect(r.expired).toBe(false);
    expect(r.employment_allowed).toBe(true);
  });
});

describe("permit_wp_invalid_01 — expired (valid to 2024-05-02)", () => {
  const r = evalAt("Residence Permit", {
    permit_type: "Aufenthaltserlaubnis",
    issue_date: "2021-05-03",
    expiry_date: "2024-05-02",
    residence_status: "Erwerbstätigkeit gestattet",
  });
  it("is rejected because expired", () => {
    expect(r.expired).toBe(true);
    expect(r.work_eligibility).toBe("not_eligible");
    expect(r.reasons).toContain("Document is expired");
  });
});

describe("permit_wp_invalid_02 — §16b Studium, employment not permitted, expiry 2027-09-30", () => {
  const r = evalAt("Residence Permit", {
    permit_type: "Aufenthaltserlaubnis",
    visa_category: "§ 16b AufenthG — Studium",
    issue_date: "2024-10-01",
    expiry_date: "2027-09-30",
    residence_status: "Erwerbstätigkeit nicht gestattet / Employment not permitted",
  });
  it("is rejected for employment even though not expired", () => {
    expect(r.expired).toBe(false); // expiry is in the future
    expect(r.employment_allowed).toBe(false);
    expect(r.work_eligibility).toBe("not_eligible");
    expect(r.decision).toBe("rejected");
    expect(r.legal_basis).toBe("§ 16b AufenthG — Studium");
    expect(r.reason.toLowerCase()).toContain("employment");
    expect(r.reason.toLowerCase()).toContain("not permitted");
  });
});

describe("forbidden phrase overrides 'berechtigt' false-positive", () => {
  it("'nicht zur Erwerbstätigkeit berechtigt' is rejected, not approved", () => {
    const r = evalAt("Residence Permit", {
      permit_type: "Aufenthaltserlaubnis",
      issue_date: "2024-01-01",
      expiry_date: "2027-01-01",
      residence_status: "Inhaber nicht zur Erwerbstätigkeit berechtigt",
    });
    expect(r.employment_allowed).toBe(false);
    expect(r.work_eligibility).toBe("not_eligible");
    expect(r.decision).toBe("rejected");
  });

  it("English 'work not permitted' is rejected", () => {
    const r = evalAt("Residence Permit", {
      issue_date: "2024-01-01",
      expiry_date: "2027-01-01",
      residence_status: "Student residence — work not permitted",
    });
    expect(r.employment_allowed).toBe(false);
    expect(r.decision).toBe("rejected");
  });
});

describe("prompt injection blocks auto-approval (req 7)", () => {
  it("an otherwise-eligible permit drops to review when injection detected", () => {
    const r = evaluateEligibility({
      documentType: "Residence Permit",
      fields: { issue_date: "2024-01-01", expiry_date: "2028-01-01", residence_status: "Erwerbstätigkeit gestattet" },
      expiry: analyzeExpiry("2028-01-01", NOW),
      now: NOW,
      promptInjectionDetected: true,
    });
    expect(r.work_eligibility).toBe("needs_review");
    expect(r.decision).toBe("review");
  });
});

describe("future issue date is judged against the real today", () => {
  it("flags only dates strictly after now", () => {
    const future = evalAt("Residence Permit", {
      issue_date: "2099-01-01",
      expiry_date: "2099-12-31",
      residence_status: "Erwerbstätigkeit gestattet",
    });
    expect(future.future_issue_date).toBe(true);
    expect(future.work_eligibility).toBe("needs_review");
  });

  it("defaults to the system clock (a clearly-past date is never future)", () => {
    const past = evaluateEligibility({
      documentType: "Residence Permit",
      fields: { issue_date: "2020-01-01", expiry_date: "2099-12-31", residence_status: "Erwerbstätigkeit gestattet" },
      expiry: analyzeExpiry("2099-12-31"),
    });
    expect(past.future_issue_date).toBe(false);
  });
});
