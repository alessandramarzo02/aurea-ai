// Aurea AI Worker — autenticazione Firebase, limiti input e chiamate Gemini.
// La Firebase Web API key e' una chiave pubblica di progetto, gia' presente nel client.
// GEMINI_API_KEY resta invece un secret Cloudflare e non deve mai essere inserita nel frontend.

const FIREBASE_PROJECT_ID = "aurea-7fca1";
const FIREBASE_API_KEY = "AIzaSyC-YmYUvx3InqPLuwsN0TD8sbUsHA_st4I";
const MAX_BODY_BYTES = 48 * 1024;
const MAX_ITEMS = 100;
const MAX_PROMPT_CHARS = 8000;
const MAX_SUMMARY_BYTES = 28 * 1024;

// Fallback best-effort per isolate. Per un limite condiviso e persistente va associato
// un Rate Limiting binding Cloudflare dopo aver creato il namespace nel dashboard.
const localRateBuckets = new Map();

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders });
}

function decodeJwtPayload(token) {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    return JSON.parse(atob(padded));
  } catch (_) {
    return null;
  }
}

async function verifyFirebaseUser(request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+([^\s]+)$/i);
  if (!match || match[1].length > 5000) return null;

  const idToken = match[1];
  const claims = decodeJwtPayload(idToken);
  const now = Math.floor(Date.now() / 1000);
  if (!claims || claims.aud !== FIREBASE_PROJECT_ID ||
      claims.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}` ||
      typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 128 ||
      !Number.isFinite(claims.exp) || claims.exp <= now ||
      !Number.isFinite(claims.iat) || claims.iat > now + 60 ||
      !Number.isFinite(claims.auth_time)) {
    return null;
  }

  // accounts:lookup verifica la firma del token con Firebase Authentication.
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken })
    }
  );
  if (!response.ok) return null;

  const accountData = await response.json().catch(() => ({}));
  const user = accountData?.users?.[0];
  if (!user || user.localId !== claims.sub || user.disabled === true) return null;

  // Rifiuta token emessi prima dell'ultima invalidazione/reimpostazione credenziali.
  const validSince = Number(user.validSince || 0);
  if (validSince && claims.auth_time < validSince) return null;

  return { uid: user.localId };
}

async function enforceRateLimit(env, userId, action) {
  const delta = action === "categorize" ? 1 : 2;

  // Se in futuro viene configurato il binding, questo diventa il limite condiviso Cloudflare.
  if (env.AUREA_RATE_LIMITER && typeof env.AUREA_RATE_LIMITER.limit === "function") {
    const result = await env.AUREA_RATE_LIMITER.limit({ key: userId, delta });
    return Boolean(result?.success);
  }

  // Fallback temporaneo: efficace solo all'interno del singolo isolate Cloudflare.
  const now = Date.now();
  const windowMs = 60_000;
  const current = localRateBuckets.get(userId);
  if (!current || now - current.startedAt >= windowMs) {
    localRateBuckets.set(userId, { startedAt: now, count: delta });
    return true;
  }
  if (current.count + delta > 10) return false;
  current.count += delta;
  if (localRateBuckets.size > 500) {
    for (const [key, value] of localRateBuckets) {
      if (now - value.startedAt >= windowMs) localRateBuckets.delete(key);
    }
  }
  return true;
}

const MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite"
];

async function callGeminiWithFallback(payload, apiKey) {
  let lastError = "Nessun modello Gemini disponibile al momento.";
  let lastStatus = 503;

  for (const model of MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (response.ok) return await response.json();

    lastStatus = response.status;
    const errorData = await response.json().catch(() => ({}));
    lastError = errorData?.error?.message || `Errore HTTP ${response.status}`;
    if (![404, 429, 503].includes(response.status)) break;
  }

  const error = new Error(lastError);
  error.status = lastStatus;
  throw error;
}

export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method !== "POST") {
      return jsonResponse({ error: "Metodo non consentito. Usa POST." }, 405, corsHeaders);
    }
    if (!env.GEMINI_API_KEY) {
      return jsonResponse({ error: "Configurazione IA incompleta sul server." }, 503, corsHeaders);
    }

    try {
      const declaredLength = Number(request.headers.get("Content-Length") || 0);
      if (declaredLength > MAX_BODY_BYTES) {
        return jsonResponse({ error: "Richiesta troppo grande." }, 413, corsHeaders);
      }

      const rawBody = await request.text();
      if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
        return jsonResponse({ error: "Richiesta troppo grande." }, 413, corsHeaders);
      }

      let body;
      try {
        body = JSON.parse(rawBody);
      } catch (_) {
        return jsonResponse({ error: "Corpo della richiesta JSON non valido." }, 400, corsHeaders);
      }

      const user = await verifyFirebaseUser(request);
      if (!user) {
        return jsonResponse({ error: "Sessione non valida o scaduta. Accedi nuovamente ad Aurea." }, 401, corsHeaders);
      }

      const { action, categories, items, profileName, summary, prompt } = body || {};
      if (action !== undefined && action !== "categorize") {
        return jsonResponse({ error: "Azione non riconosciuta." }, 400, corsHeaders);
      }
      if (!(await enforceRateLimit(env, user.uid, action || "advisor"))) {
        return jsonResponse({ error: "Hai raggiunto il limite temporaneo di richieste IA. Riprova tra un minuto." }, 429, corsHeaders);
      }

      if (action === "categorize") {
        if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS ||
            !categories || typeof categories !== "object") {
          return jsonResponse({ error: `Invia da 1 a ${MAX_ITEMS} movimenti e le categorie valide.` }, 400, corsHeaders);
        }

        const expenseCats = Array.isArray(categories.expense) ? categories.expense : [];
        const incomeCats = Array.isArray(categories.income) ? categories.income : [];
        const validCategories = (list) => list.length > 0 && list.length <= 100 &&
          list.every(value => typeof value === "string" && value.trim().length > 0 && value.length <= 60);
        if (!validCategories(expenseCats) || !validCategories(incomeCats)) {
          return jsonResponse({ error: "Elenco categorie non valido." }, 400, corsHeaders);
        }

        const cleanItems = [];
        for (const item of items) {
          if (!item || !["income", "expense"].includes(item.type) ||
              !Number.isFinite(Number(item.amount)) || Number(item.amount) < 0 ||
              typeof item.desc !== "string" || item.desc.length > 300) {
            return jsonResponse({ error: "Uno o più movimenti non sono validi." }, 400, corsHeaders);
          }
          cleanItems.push({
            type: item.type,
            amount: Number(item.amount),
            desc: item.desc.trim()
          });
        }

        const instruction = `Sei un assistente contabile italiano. Assegna una categoria esatta a ciascun movimento.\n` +
          `1. Per type="expense", scegli esclusivamente da: ${JSON.stringify(expenseCats)}\n` +
          `2. Per type="income", scegli esclusivamente da: ${JSON.stringify(incomeCats)}\n` +
          `3. Restituisci SOLO un array JSON di stringhe, esattamente ${cleanItems.length} elementi, senza testo aggiuntivo.\n\n` +
          `Movimenti: ${JSON.stringify(cleanItems)}`;

        const geminiData = await callGeminiWithFallback({
          contents: [{ role: "user", parts: [{ text: instruction }] }],
          generationConfig: { temperature: 0.1, responseMimeType: "application/json", maxOutputTokens: 1200 }
        }, env.GEMINI_API_KEY);

        const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
        let parsedCategories;
        try {
          parsedCategories = JSON.parse(rawText);
        } catch (_) {
          const match = rawText.match(/\[[\s\S]*\]/);
          parsedCategories = match ? JSON.parse(match[0]) : null;
        }
        if (!Array.isArray(parsedCategories) || parsedCategories.length !== cleanItems.length) {
          return jsonResponse({ error: "L'IA ha restituito un risultato incompleto. Ripeti la categorizzazione." }, 502, corsHeaders);
        }

        const sanitized = cleanItems.map((item, index) => {
          const validList = item.type === "income" ? incomeCats : expenseCats;
          const fallback = validList[validList.length - 1];
          const candidate = parsedCategories[index];
          return validList.includes(candidate) ? candidate : fallback;
        });
        return jsonResponse({ categories: sanitized }, 200, corsHeaders);
      }

      const userPrompt = String(prompt || "Analizza la situazione finanziaria di questo profilo.").trim();
      const safeProfile = String(profileName || "Profilo Attivo").slice(0, 80);
      if (userPrompt.length > MAX_PROMPT_CHARS) {
        return jsonResponse({ error: "La richiesta è troppo lunga. Riducila e riprova." }, 400, corsHeaders);
      }

      const summaryText = JSON.stringify(summary || {}, null, 2);
      if (new TextEncoder().encode(summaryText).byteLength > MAX_SUMMARY_BYTES) {
        return jsonResponse({ error: "I dati finanziari inviati superano il limite consentito." }, 413, corsHeaders);
      }

      const advisorPrompt = `Sei il consulente finanziario personale dell'app Aurea. Rispondi in italiano in modo chiaro, concreto, diretto e ben strutturato. Non inventare numeri: usa esclusivamente i dati forniti e segnala quando un dato manca. Non sostituire un commercialista o un consulente abilitato.\n` +
        `Profilo analizzato: ${safeProfile}\n\n` +
        `Dati finanziari reali del profilo (importi in EUR):\n${summaryText}\n\n` +
        `Richiesta dell'utente:\n${userPrompt}`;

      const geminiData = await callGeminiWithFallback({
        contents: [{ role: "user", parts: [{ text: advisorPrompt }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: 2500 }
      }, env.GEMINI_API_KEY);

      const replyText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
        "Non sono riuscito a generare un'analisi al momento. Riprova tra poco.";
      return jsonResponse({ reply: replyText }, 200, corsHeaders);
    } catch (error) {
      console.error("Aurea AI Worker error:", error);
      const status = [400, 401, 413, 429, 503].includes(error?.status) ? error.status : 502;
      return jsonResponse({ error: status === 429 ? "Servizio IA momentaneamente occupato." : "Servizio IA temporaneamente non disponibile." }, status, corsHeaders);
    }
  }
};
