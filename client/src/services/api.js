export const API_URL =
  import.meta.env.VITE_API_URL || "http://localhost:3001";

export function streamChat({
  prompt,
  sessionId,
  preferredProvider,
  routingPreference,
  signal,
}) {
  return fetch(`${API_URL}/api/chat/stream`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt,
      ...(sessionId ? { sessionId } : {}),
      ...(preferredProvider ? { preferredProvider } : {}),
      ...(routingPreference && routingPreference !== "balanced"
        ? { routingPreference }
        : {}),
    }),
    signal,
  });
}

export async function apiRequest(path, options = {}) {
  const { body, headers = {}, ...rest } = options;
  const isFormData = body instanceof FormData;

  const response = await fetch(`${API_URL}${path}`, {
    ...rest,
    credentials: "include",
    headers: {
      ...(isFormData ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: isFormData
      ? body
      : body !== undefined
        ? JSON.stringify(body)
        : undefined,
  });

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }

  if (!response.ok) {
    const err = new Error(
      data?.error || data?.reason || `HTTP ${response.status}`
    );
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data;
}