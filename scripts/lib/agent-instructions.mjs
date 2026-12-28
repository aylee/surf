export function addsAgentInstructions(path) {
  if (path === "AGENTS.md" || path === "CLAUDE.md") return false;
  return (
    /(?:^|\/)(?:AGENTS(?:\.override)?|CLAUDE(?:\.local)?|GEMINI|SKILL|copilot-instructions)\.md$/i.test(path) ||
    /(?:^|\/)\.(?:cursorrules$|cursor\/|claude\/.*\.md$)/i.test(path) ||
    /(?:^|\/)\.github\/(?:instructions\/.*\.instructions|agents\/.*|prompts\/.*\.prompt)\.md$/i.test(path)
  );
}
