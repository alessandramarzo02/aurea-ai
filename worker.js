export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json; charset=utf-8"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return new Response(
        JSON.stringify({ error: "Metodo non consentito. Usa POST." }),
        { status: 405, headers: corsHeaders }
      );
    }

    if (!env.GEMINI_API_KEY) {
      return new Response(
        JSON.stringify({ error: "Chiave GEMINI_API_KEY mancante nelle variabili d'ambiente del Worker." }),
        { status: 500, headers: corsHeaders }
      );
    }

    try {
      const body = await request.json();
      const { action, categories, items, profileName, summary, prompt } = body || {};

      const MODELS = [
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-2.5-flash-lite"
      ];

      async function callGeminiWithFallback(payload) {
        let lastError = "Nessun modello Gemini disponibile al momento.";
        let lastStatus = 503;

        for (const model of MODELS) {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });

          if (res.ok) {
            return await res.json();
          }

          lastStatus = res.status;
          const errJson = await res.json().catch(() => ({}));
          lastError = errJson?.error?.message || `Errore HTTP ${res.status}`;

          if (res.status !== 503 && res.status !== 429 && res.status !== 404) {
            break;
          }
        }

        const err = new Error(lastError);
        err.status = lastStatus;
        throw err;
      }

      if (action === "categorize") {
        if (!Array.isArray(items) || !items.length || !categories) {
          return new Response(
            JSON.stringify({ error: "Dati movimenti o categorie mancanti." }),
            { status: 400, headers: corsHeaders }
          );
        }

        const expenseCats = Array.isArray(categories.expense) ? categories.expense : ["Altro"];
        const incomeCats = Array.isArray(categories.income) ? categories.income : ["Altre Entrate"];

        const instruction = `Sei un assistente contabile italiano. Devi assegnare una categoria esatta a ciascun movimento bancario.
Regole obbligatorie:
1. Per movimenti con type === "expense", scegli ESCLUSIVAMENTE una voce da: ${JSON.stringify(expenseCats)}
2. Per movimenti con type === "income", scegli ESCLUSIVAMENTE una voce da: ${JSON.stringify(incomeCats)}
3. Restituisci SOLO un array JSON di stringhe della stessa identica lunghezza dell'input (${items.length} elementi), senza markdown né testo aggiuntivo.

Movimenti da categorizzare:
${JSON.stringify(items)}`;

        const geminiData = await callGeminiWithFallback({
          contents: [{ role: "user", parts: [{ text: instruction }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json"
          }
        });

        const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";
        let parsedCategories = [];

        try {
          parsedCategories = JSON.parse(rawText);
        } catch (_) {
          const match = rawText.match(/\[[\s\S]*\]/);
          if (match) parsedCategories = JSON.parse(match[0]);
        }

        if (!Array.isArray(parsedCategories)) {
          throw new Error("Risposta non valida dal modello durante la categorizzazione.");
        }

        const sanitized = items.map((item, idx) => {
          const validList = item.type === "income" ? incomeCats : expenseCats;
          const fallback = validList[validList.length - 1];
          const candidate = parsedCategories[idx];
          return validList.includes(candidate) ? candidate : fallback;
        });

        return new Response(
          JSON.stringify({ categories: sanitized }),
          { status: 200, headers: corsHeaders }
        );
      }

      const userPrompt = String(prompt || "Analizza la situazione finanziaria di questo profilo.").trim();
      const safeProfile = String(profileName || "Profilo Attivo");

      const advisorPrompt = `Sei il consulente finanziario personale dell'app Aurea. Rispondi in italiano in modo chiaro, concreto, diretto e ben strutturato (usa elenchi puntati semplici se utile, senza tabelle markdown complesse).
Profilo analizzato: ${safeProfile}

Dati finanziari reali del profilo (importi in EUR):
${JSON.stringify(summary || {}, null, 2)}

Richiesta dell'utente:
${userPrompt}`;

      const geminiData = await callGeminiWithFallback({
        contents: [{ role: "user", parts: [{ text: advisorPrompt }] }],
        generationConfig: {
          temperature: 0.4
        }
      });

      const replyText =
        geminiData?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
        "Non sono riuscito a generare un'analisi al momento. Riprova tra poco.";

      return new Response(
        JSON.stringify({ reply: replyText }),
        { status: 200, headers: corsHeaders }
      );

    } catch (err) {
      return new Response(
        JSON.stringify({ error: err.message || "Errore interno del Worker IA." }),
        { status: err.status || 500, headers: corsHeaders }
      );
    }
  }
};
