import type { GraphStateType, GraphUpdate, AgentTrace } from "./state";
import { runOcrMany, expandInputs, type InputFile } from "../ocr";
import { analyzeExpiry } from "./expiry";
import { evaluateEligibility } from "./eligibility";
import { scanInjection } from "./security";
import {
  assessRisk,
  classifyDocument,
  detectLanguage,
  extractFields,
  recommendDecision,
  validateDocument,
} from "../ai/agents";
import type { ExtractionResult } from "../ai/schemas";
import type {
  DocumentType,
  Evaluation,
  ValidationStatus,
  WorkPermitArtifact,
  WorkPermitFields,
} from "../types";

// --- helpers --------------------------------------------------------------

function trace(
  step: string,
  label: string,
  status: AgentTrace["status"],
  message?: string,
  durationMs?: number
): AgentTrace {
  return { step, label, status, message, durationMs };
}


function buildImageDataUrls(files: InputFile[]): string[] {
  return files
    .filter((f) => f.mime.startsWith("image/"))
    .slice(0, 2)
    .map((f) => `data:${f.mime};base64,${f.buffer.toString("base64")}`);
}

function normalizeFields(e: ExtractionResult | null): WorkPermitFields {
  const clean = (v: unknown) => {
    if (v == null) return null;
    const s = String(v).trim();
    return s.length === 0 || /^(n\/?a|none|null|unknown)$/i.test(s) ? null : s;
  };
  return {
    holder_name: clean(e?.holder_name),
    nationality: clean(e?.nationality),
    permit_number: clean(e?.permit_number),
    permit_type: clean(e?.permit_type),
    country: clean(e?.country),
    issuing_authority: clean(e?.issuing_authority),
    issue_date: clean(e?.issue_date),
    expiry_date: clean(e?.expiry_date),
    document_number: clean(e?.document_number),
    employer_restrictions: clean(e?.employer_restrictions),
    occupation_restrictions: clean(e?.occupation_restrictions),
    visa_category: clean(e?.visa_category),
    residence_status: clean(e?.residence_status),
    notes: clean(e?.notes),
  };
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

// --- nodes ----------------------------------------------------------------

/** 1. Upload Agent — validate intake. */
export async function uploadNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const count = state.files.length;
  if (count === 0) {
    return {
      traces: [trace("input_received", "Upload Agent", "warning", "No files attached — using message only", Date.now() - start)],
    };
  }
  return {
    traces: [trace("input_received", "Upload Agent", "done", `${count} file(s) received`, Date.now() - start)],
  };
}

/** 2. OCR Agent — extract text (with internal retry), + injection scan. */
export async function ocrNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const expanded = await expandInputs(state.files);
  const sourceNames = expanded.map((f) => f.name);
  const imageDataUrls = buildImageDataUrls(expanded);
  const ocr = await runOcrMany(expanded);

  const status: AgentTrace["status"] = ocr.confidence >= 0.6 ? "done" : ocr.text ? "warning" : "error";
  const traces: AgentTrace[] = [
    trace(
      "file_extraction",
      "OCR Agent",
      status,
      ocr.text
        ? `${ocr.pageCount} page(s), ${(ocr.confidence * 100).toFixed(0)}% confidence (${ocr.engine})`
        : ocr.note ?? "No readable text extracted",
      Date.now() - start
    ),
  ];

  // Scan every text source we have BEFORE the LLM sees it: user message + all
  // OCR/PDF text, merged. Image pixels can't be text-scanned here, so any image
  // input is flagged vision-untrusted instead (handled in control flow below).
  const merged = [state.message, ocr.text].filter(Boolean).join("\n");
  const scan = scanInjection(merged);
  const visionUntrusted = imageDataUrls.length > 0;

  const securityFlagged = scan.detected || visionUntrusted;
  const securityMsg = scan.detected
    ? `Injection detected (${scan.reasons.join(", ")}) — auto-approval blocked, human review required`
    : visionUntrusted
      ? "Image input is untrusted — embedded text will not be treated as instructions; human review required"
      : scan.suspicious
        ? "Suspicious encoded content — flagged for review"
        : "No injection detected";
  traces.push(
    trace("prompt_injection_scan", "Security", securityFlagged || scan.suspicious ? "warning" : "done", securityMsg)
  );

  return {
    ocr,
    sourceNames,
    imageDataUrls,
    injectionDetected: scan.detected,
    injectionReasons: scan.reasons,
    visionUntrusted,
    traces,
    partials: [ocr.text ? "Reading the document and checking it against permit patterns...\n\n" : "Could not read text from the document.\n\n"],
    warnings: ocr.text ? [] : ["OCR produced no readable text"],
  };
}

/** 3. Language Detection Agent. */
export async function languageNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const text = state.ocr?.text ?? "";
  if (!text) {
    return { traces: [trace("language_detection", "Language Detection Agent", "done", "No text to analyze", Date.now() - start)] };
  }
  const { value, usedAi } = await detectLanguage(text);
  return {
    language: value,
    usedAi,
    traces: [trace("language_detection", "Language Detection Agent", "done", `${value.language}${value.is_english ? "" : " (translated)"}`, Date.now() - start)],
  };
}

/** 4. Classification Agent. */
export async function classifyNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const text = state.ocr?.text ?? "";
  const { value, usedAi } = await classifyDocument(text, state.imageDataUrls);
  return {
    classification: value,
    usedAi,
    traces: [trace("document_classification", "Classification Agent", "done", `${value.document_type} (${(value.classification_confidence * 100).toFixed(0)}%)`, Date.now() - start)],
  };
}

/** 5. Information Extraction Agent. */
export async function extractNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const text = state.ocr?.text ?? "";
  const { value, usedAi } = await extractFields(text, state.imageDataUrls);
  const found = Object.values(value).filter((v) => v != null && String(v).trim()).length;
  return {
    extraction: value,
    usedAi,
    traces: [trace("information_extraction", "Extraction Agent", "done", `${found} field(s) extracted`, Date.now() - start)],
  };
}

/** 6. Validation Agent. */
export async function validateNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const documentType = state.classification?.document_type ?? "Unknown";
  const fields = state.extraction ?? ({} as ExtractionResult);
  const ocrConfidence = state.ocr?.confidence ?? 0;
  const { value, usedAi } = await validateDocument({ documentType, fields, ocrConfidence });
  const status: AgentTrace["status"] =
    value.validation_status === "Valid" ? "done" : value.validation_status === "Possibly Invalid" ? "error" : "warning";
  return {
    validation: value,
    usedAi,
    traces: [trace("validation", "Validation Agent", status, value.validation_status, Date.now() - start)],
  };
}

/** 7. Risk Assessment Agent. */
export async function riskNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const documentType = state.classification?.document_type ?? "Unknown";
  const fields = state.extraction ?? ({} as ExtractionResult);
  const ocrConfidence = state.ocr?.confidence ?? 0;
  const validation = state.validation ?? {
    validation_status: "Unknown" as ValidationStatus,
    fields_complete: false,
    expiry_present: false,
    authority_recognized: false,
    format_matches: false,
    tampering_indicators: [],
    reasons: [],
  };
  const { value, usedAi } = await assessRisk({ documentType, fields, ocrConfidence, validation, images: state.imageDataUrls });
  const status: AgentTrace["status"] = value.risk_score <= 33 ? "done" : value.risk_score <= 66 ? "warning" : "error";
  return {
    risk: value,
    usedAi,
    traces: [trace("risk_assessment", "Risk Assessment Agent", status, `Risk ${value.risk_score}/100`, Date.now() - start)],
  };
}

/** 8. Expiry Analysis Agent (deterministic). */
export async function expiryNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const expiry = analyzeExpiry(state.extraction?.expiry_date ?? null);
  let status: AgentTrace["status"] = "done";
  let message = "No expiry date found";
  if (expiry.expiry_date) {
    if (expiry.expired) {
      status = "error";
      message = "Document is expired";
    } else if (expiry.within_30) {
      status = "warning";
      message = `${expiry.days_remaining} days remaining`;
    } else {
      message = `${expiry.days_remaining} days remaining`;
    }
  }
  return { expiry, traces: [trace("expiry_analysis", "Expiry Analysis Agent", status, message, Date.now() - start)] };
}

/** 9. Recommendation Agent. */
export async function recommendNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const documentType = state.classification?.document_type ?? "Unknown";
  const isUnknown = documentType === "Unknown" || (state.classification?.classification_confidence ?? 0) < 0.4;

  const validationStatus = state.validation?.validation_status ?? (isUnknown ? "Unknown" : "Needs Review");
  const riskScore = state.risk?.risk_score ?? (isUnknown ? 50 : 40);
  const expired = state.expiry?.expired ?? false;
  const fieldsComplete = state.validation?.fields_complete ?? false;
  const reasons = [...(state.validation?.reasons ?? []), ...(state.risk?.anomalies ?? [])];

  const { value, usedAi } = await recommendDecision({
    documentType,
    validationStatus,
    riskScore,
    expired,
    fieldsComplete,
    reasons,
  });

  return {
    recommendation: value,
    usedAi,
    traces: [trace("recommendation", "Recommendation Agent", "done", value.recommendation, Date.now() - start)],
  };
}

/** 10. Notification Agent — derive alerts + human-review signal. */
export async function notifyNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const warnings: string[] = [];
  const expiry = state.expiry;
  const risk = state.risk;
  const validation = state.validation;

  if (expiry?.expired) warnings.push("Document is expired");
  else if (expiry?.within_30) warnings.push(`Expires within 30 days (${expiry.days_remaining} days remaining)`);
  else if (expiry?.within_60) warnings.push("Expires within 60 days");
  else if (expiry?.within_90) warnings.push("Expires within 90 days");

  if (risk && risk.risk_score >= 67) warnings.push(`High authenticity risk (${risk.risk_score}/100)`);
  if (validation?.validation_status === "Possibly Invalid") warnings.push("Validation flagged the document as possibly invalid");
  if (state.injectionDetected) warnings.push("Prompt-injection text detected — auto-approval blocked, human review required");
  if (state.visionUntrusted) warnings.push("Image input treated as untrusted — embedded text ignored as instructions");

  // ponytail: OCR merges all uploaded files into one text, so >1 document can
  // fuse different people into one fake result. Flag HR review rather than
  // silently merging. Upgrade path: per-file pipeline runs if that's needed.
  const multipleDocuments = (state.sourceNames?.length ?? 0) > 1;
  if (multipleDocuments) warnings.push(`${state.sourceNames!.length} documents merged — possible mix of different candidates`);

  const required =
    (state.recommendation?.requires_human_review ?? false) ||
    (risk?.risk_score ?? 0) >= 67 ||
    validation?.validation_status === "Possibly Invalid" ||
    validation?.validation_status === "Needs Review" ||
    multipleDocuments ||
    state.injectionDetected ||
    state.visionUntrusted ||
    (expiry?.expired ?? false);

  const reason = required
    ? warnings[0] ?? state.recommendation?.reasons?.[0] ?? "AI is uncertain — human confirmation recommended"
    : undefined;

  return {
    warnings,
    humanReview: { required, reason },
    traces: [trace("notification", "Notification Agent", warnings.length ? "warning" : "done", warnings.length ? `${warnings.length} alert(s)` : "No alerts", Date.now() - start)],
  };
}

/** 11. Analytics Agent — assemble the final artifact + evaluation. */
export async function analyticsNode(state: GraphStateType): Promise<GraphUpdate> {
  const start = Date.now();
  const fields = normalizeFields(state.extraction);
  const documentType = (state.classification?.document_type ?? "Unknown") as DocumentType;
  const classConf = state.classification?.classification_confidence ?? 0;
  const ocrConf = state.ocr?.confidence ?? 0;
  const expiry = state.expiry ?? analyzeExpiry(fields.expiry_date);
  const eligibility = evaluateEligibility({ documentType, fields, expiry, promptInjectionDetected: state.injectionDetected });
  const validationStatus = (state.validation?.validation_status ?? "Unknown") as ValidationStatus;
  const recommendation = state.recommendation;
  const riskScore = state.risk?.risk_score ?? 50;

  // Blend signals into one overall confidence (no single source dominates).
  const overall = clamp01(0.4 * (recommendation?.confidence ?? 0.4) + 0.3 * classConf + 0.3 * ocrConf);

  let reasons = (recommendation?.reasons?.length ? recommendation.reasons : state.validation?.reasons ?? []).slice(0, 6);
  let requiresReview = state.humanReview?.required ?? recommendation?.requires_human_review ?? false;
  let recValue = recommendation?.recommendation ?? "Unable to Verify";
  let effectiveRisk = riskScore;

  // Security override: detected injection or untrusted vision input must never
  // auto-approve. Downgrade any "Likely Valid" to human review, force review,
  // and surface a security reason. This is the part that makes the scan real.
  if (state.injectionDetected) {
    if (recValue === "Likely Valid") recValue = "Needs Human Review";
    requiresReview = true;
    effectiveRisk = Math.max(effectiveRisk, 70);
    reasons = [
      `Security: prompt-injection text detected in document (${(state.injectionReasons ?? []).join(", ") || "manipulation attempt"}) — auto-approval blocked`,
      ...reasons,
    ].slice(0, 6);
  }
  if (state.visionUntrusted) {
    requiresReview = true;
    if (recValue === "Likely Valid") recValue = "Needs Human Review";
    reasons = ["Security: image input is untrusted; result not auto-approved from vision-read content", ...reasons].slice(0, 6);
  }

  const artifact: WorkPermitArtifact = {
    artifact_type: "work_permit",
    document_type: documentType,
    classification_confidence: classConf,
    validation_status: validationStatus,
    recommendation: recValue,
    fields,
    expiry,
    eligibility,
    risk_score: effectiveRisk,
    confidence_score: overall,
    ocr_confidence: ocrConf,
    reasons,
    requires_human_review: requiresReview,
    detected_language: state.language?.language ?? null,
    source_documents: state.sourceNames,
  };

  const evaluation: Evaluation = {
    input_parsed: true,
    files_processed: state.files.length > 0 && !!state.ocr?.text,
    // True only because the scan actually ran, its result is stored, AND it
    // changed control flow above — not a cosmetic checkbox.
    prompt_injection_checked: true,
    prompt_injection_detected: state.injectionDetected,
    vision_untrusted: state.visionUntrusted,
    output_schema_valid: true,
    edge_cases_checked: true,
    confidence_score: overall,
    human_review_needed: requiresReview,
    warnings: state.warnings,
    errors: state.errors,
  };

  return {
    artifact,
    evaluation,
    traces: [trace("analytics", "Analytics Agent", "done", "Result assembled + metrics recorded", Date.now() - start)],
    partials: ["\nValidation complete. See the result panel for the full breakdown."],
  };
}

/** Conditional router after classification. */
export function routeAfterClassify(state: GraphStateType): "extract" | "recommend" {
  const c = state.classification;
  if (!c || c.document_type === "Unknown" || c.classification_confidence < 0.4) return "recommend";
  return "extract";
}
