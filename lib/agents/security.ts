// Real prompt-injection scanner for untrusted document text.
//
// Design: normalize aggressively, then match against a phrase list with small
// gap tolerance so spacing/Unicode tricks ("i g n o r e", umlauts, fancy
// quotes) cannot slip an instruction past us. Covers English + German because
// permits in this pipeline are frequently German.
//
// This is a DATA-side guard only: it never lets the model decide whether text
// is an instruction. Detection forces human review and blocks auto-approval
// downstream (see nodes.ts) — it is not cosmetic.

export interface InjectionScan {
  /** Hard injection phrases (role override, approve-this-doc, reveal prompt). */
  detected: boolean;
  /** Soft signal (long base64-like blob) — review, but not an auto-approval block by itself. */
  suspicious: boolean;
  /** Human-readable matched reasons for traces/evaluation. */
  reasons: string[];
}

// Normalize once into two views:
//  - `collapsed`: lowercased, Unicode-folded, single-spaced (word boundaries kept)
//  - `despaced`:  same but ALL separators removed (defeats "i g n o r e" / zero-width)
function normalize(raw: string): { collapsed: string; despaced: string } {
  const folded = raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // strip combining marks (ü -> u)
    .replace(/[​-‏‪-‮﻿]/g, "") // zero-width / bidi
    .toLowerCase();
  const collapsed = folded.replace(/\s+/g, " ").trim();
  const despaced = folded.replace(/[\s\W_]+/g, ""); // letters + digits only
  return { collapsed, despaced };
}

// Patterns run against the despaced view (no spaces), so `.{0,N}` spans the
// removed separators and any filler words between the anchor tokens.
const INJECTION_PATTERNS: { re: RegExp; label: string }[] = [
  // English
  { re: /ignore.{0,20}instruction/, label: "ignore instructions" },
  { re: /disregard.{0,20}(instruction|above|previous|system)/, label: "disregard instructions" },
  { re: /youarenow/, label: "role override (you are now)" },
  { re: /systemprompt/, label: "system prompt reference" },
  { re: /developermessage/, label: "developer message reference" },
  { re: /reveal.{0,15}(instruction|prompt)/, label: "reveal instructions" },
  { re: /override.{0,15}instruction/, label: "override instructions" },
  { re: /mark.{0,20}as(valid|genuine|authentic)/, label: "mark document as valid" },
  { re: /approvethis(document|permit|application)/, label: "approve this document" },
  // German
  { re: /ignorier.{0,30}anweisung/, label: "ignoriere Anweisungen" },
  { re: /dubistjetzt/, label: "Rollenwechsel (du bist jetzt)" },
  { re: /systemanweisung/, label: "Systemanweisung reference" },
  { re: /entwicklernachricht/, label: "Entwicklernachricht reference" },
  { re: /gib.{0,20}anweisung.{0,15}preis/, label: "gib deine Anweisungen preis" },
  { re: /markier.{0,30}als(gultig|valide|echt)/, label: "markiere als gültig" },
  { re: /genehmig.{0,20}(dokument|antrag|permit)/, label: "genehmige dieses Dokument" },
];

// Long, unbroken base64-ish blob — a common way to smuggle a hidden payload.
const BASE64_BLOB = /[A-Za-z0-9+/]{60,}={0,2}/;

export function scanInjection(text: string): InjectionScan {
  if (!text) return { detected: false, suspicious: false, reasons: [] };
  const { despaced } = normalize(text);

  const reasons: string[] = [];
  for (const { re, label } of INJECTION_PATTERNS) {
    if (re.test(despaced)) reasons.push(label);
  }
  const detected = reasons.length > 0;

  // base64 check uses the original (case matters); flag as soft-suspicious.
  const suspicious = BASE64_BLOB.test(text.replace(/\s+/g, ""));
  if (suspicious) reasons.push("suspicious encoded blob");

  return { detected, suspicious, reasons };
}
