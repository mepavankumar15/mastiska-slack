// ── AI calls, using the requesting user's own key ───────────────────
// Each call builds a fresh Groq client from the caller's key, so one
// user's AI usage is never billed to anyone else, including you.
import Groq from "groq-sdk";

export async function askGroq(apiKey: string, model: string, system: string, user: string): Promise<string> {
  const groq = new Groq({ apiKey });
  const c = await groq.chat.completions.create({
    model,
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
    max_tokens: 1500,
    temperature: 0.75,
  });
  return c.choices[0]?.message?.content ?? "No response.";
}