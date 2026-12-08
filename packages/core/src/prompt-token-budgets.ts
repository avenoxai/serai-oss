/**
 * Shared ceiling for UserPromptSubmit additional context and its atomic skill-hint block.
 *
 * This module must stay dependency-free. `harness.ts` and `context/skill-hints.ts` sit in a cycle,
 * and a module-scope initializer that read one of these values across that cycle evaluated to
 * `undefined` whenever `context.js` loaded first, which silently capped every UserPromptSubmit
 * injection at nothing (SKR-22). Both modules now read the value from here and re-export it under
 * its old name, so there is one literal and no load order that can zero it.
 */
export const USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP = 900;

/**
 * Token budget the rendered hint block degrades itself into when the caller passes no remainder.
 * It is the prompt cap by definition: the `skill-hints` part is atomic, so a block that overshoots
 * the shared cap is dropped whole rather than truncated, and degrading inside the block is what
 * keeps the skill names.
 */
export const SKILL_HINT_BLOCK_TOKEN_BUDGET = USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP;
