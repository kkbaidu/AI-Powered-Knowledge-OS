// Who runs Atlas and how to reach them, shown on the privacy notice and terms (ADR-050).
// Left empty until the owner fills them in: the pages then say they are a draft, so an
// unfinished notice never passes for a final one.
export const LEGAL = {
  operator: "", // the person or company that runs Atlas, e.g. "Example Ltd"
  contact: "", // an address that a person reads, e.g. "privacy@example.com"
  updated: "17 December 2026",
};

export const legalIsFinal = () => LEGAL.operator !== "" && LEGAL.contact !== "";
export const operatorName = () => LEGAL.operator || "the operator of Atlas";
export const contactLine = () => (LEGAL.contact ? LEGAL.contact : "the contact address (not yet set)");
