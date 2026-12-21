// ── AI calls, using the requesting user's own key ───────────────────
// Talks to any OpenAI-compatible chat-completions endpoint (Groq,
// OpenAI, OpenRouter, a locally-hosted model, anything that implements
// POST {baseUrl}/chat/completions) — plain fetch, no provider-specific
// SDK, so one user's key and base URL never gets routed through code
// written for a different provider.
export const DEFAULT_AI_BASE_URL = "https://api.groq.com/openai/v1";
export const DEFAULT_AI_MODEL = "openai/gpt-oss-120b";

export async function askAI(
  apiKey: string,
  model: string,
  system: string,
  user: string,
  baseUrl: string = DEFAULT_AI_BASE_URL
): Promise<string> {
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: 1500,
      temperature: 0.75,
    }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`AI request failed (${r.status}): ${body.slice(0, 300)}`);
  }
  const data: any = await r.json();
  return data?.choices?.[0]?.message?.content ?? "No response.";
}