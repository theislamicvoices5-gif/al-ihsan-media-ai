
const REDIRECT_URI =
  "https://al-ihsan-media-ai.tackmobile4.workers.dev/oauth/callback";

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/yt-analytics.readonly"
].join(" ");

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/oauth/callback") {
      return handleOAuthCallback(request, env);
    }

    if (request.method === "GET") {
      return new Response("Al-Ihsan Media AI is running.");
    }

    if (request.method === "POST") {
      const update = await request.json();
      const message = update.message;

      if (!message?.text) return new Response("OK");

      const chatId = message.chat.id;
      const text = message.text.trim();

      if (text === "/start") {
        await sendTelegram(env, chatId,
          "আসসালামু আলাইকুম! Al-Ihsan Media AI চালু হয়েছে।\n\n/auth - YouTube সংযোগ\n/status - চ্যানেলের অবস্থা\n\nসাধারণ প্রশ্নও করতে পারেন।"
        );
        return new Response("OK");
      }

      if (text === "/auth") {
        const state = crypto.randomUUID();

        await env.YOUTUBE_KV.put(
          "oauth_state_" + state,
          String(chatId),
          { expirationTtl: 600 }
        );

        const googleUrl = new URL(
          "https://accounts.google.com/o/oauth2/v2/auth"
        );

        googleUrl.searchParams.set("client_id", env.YOUTUBE_CLIENT_ID);
        googleUrl.searchParams.set("redirect_uri", REDIRECT_URI);
        googleUrl.searchParams.set("response_type", "code");
        googleUrl.searchParams.set("scope", GOOGLE_SCOPES);
        googleUrl.searchParams.set("access_type", "offline");
        googleUrl.searchParams.set("prompt", "consent");
        googleUrl.searchParams.set("state", state);

        await sendTelegram(env, chatId,
          "YouTube সংযোগ করতে নিচের লিংকে চাপ দিন:\n\n" +
          googleUrl.toString()
        );
        return new Response("OK");
      }

      if (text === "/status") {
        try {
          const accessToken = await getAccessToken(env);

          const response = await fetch(
            "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
            {
              headers: {
                Authorization: "Bearer " + accessToken
              }
            }
          );

          const data = await response.json();

          if (!response.ok || !data.items?.length) {
            throw new Error(data.error?.message || "চ্যানেল পাওয়া যায়নি");
          }

          const channel = data.items[0];

          await sendTelegram(env, chatId,
            "YouTube সংযোগ সফল!\n\nচ্যানেল: " +
            channel.snippet.title +
            "\nচ্যানেল ID: " +
            channel.id
          );
        } catch (error) {
          await sendTelegram(env, chatId,
            "YouTube সংযোগ যাচাই করা যায়নি: " + error.message
          );
        }
        return new Response("OK");
      }

      try {
        const reply = await askGemini(env, text);
        await sendTelegram(env, chatId, reply);
      } catch (error) {
        await sendTelegram(env, chatId,
          "AI সংযোগে সমস্যা হয়েছে। আবার চেষ্টা করুন।"
        );
      }

      return new Response("OK");
    }

    return new Response("Method not allowed", { status: 405 });
  }
};

async function handleOAuthCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!code || !state) {
    return new Response("Authorization failed.", { status: 400 });
  }

  const key = "oauth_state_" + state;
  const chatId = await env.YOUTUBE_KV.get(key);

  if (!chatId) {
    return new Response(
      "Invalid or expired authorization request.",
      { status: 400 }
    );
  }

  await env.YOUTUBE_KV.delete(key);

  const tokenResponse = await fetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        code,
        client_id: env.YOUTUBE_CLIENT_ID,
        client_secret: env.YOUTUBE_CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        grant_type: "authorization_code"
      })
    }
  );

  const tokens = await tokenResponse.json();

  if (!tokenResponse.ok) {
    await sendTelegram(env, chatId,
      "Google authorization ব্যর্থ হয়েছে: " +
      (tokens.error_description || tokens.error || "Unknown error")
    );
    return new Response("Google authorization failed.", { status: 400 });
  }

  if (tokens.refresh_token) {
    await env.YOUTUBE_KV.put(
      "youtube_refresh_token",
      tokens.refresh_token
    );
  }

  if (!tokens.refresh_token) {
    const existing = await env.YOUTUBE_KV.get("youtube_refresh_token");

    if (!existing) {
      await sendTelegram(env, chatId,
        "Refresh token পাওয়া যায়নি। আবার /auth চেষ্টা করুন।"
      );
      return new Response("Refresh token missing.", { status: 400 });
    }
  }

  await sendTelegram(env, chatId,
    "Google authorization সফল হয়েছে! এখন /status লিখে YouTube চ্যানেল যাচাই করুন।"
  );

  return new Response(
    "YouTube authorization successful. You may return to Telegram."
  );
}

async function getAccessToken(env) {
  const refreshToken = await env.YOUTUBE_KV.get(
    "youtube_refresh_token"
  );

  if (!refreshToken) {
    throw new Error("আগে /auth দিয়ে YouTube সংযোগ করুন।");
  }

  const response = await fetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        client_id: env.YOUTUBE_CLIENT_ID,
        client_secret: env.YOUTUBE_CLIENT_SECRET,
        refresh_token: refreshToken,
        grant_type: "refresh_token"
      })
    }
  );

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    throw new Error(
      data.error_description || data.error || "Token refresh failed"
    );
  }

  return data.access_token;
}

async function askGemini(env, prompt) {
  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" +
    encodeURIComponent(env.GEMINI_API_KEY),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [{ text: prompt }]
          }
        ]
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error?.message || "Gemini API error");
  }

  return (
    data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("") || "উত্তর পাওয়া যায়নি।"
  );
}

async function sendTelegram(env, chatId, text) {
  const message = String(text || "কোনো উত্তর পাওয়া যায়নি।");
  const chunks = message.match(/[\s\S]{1,3900}/g) || [""];

  for (const chunk of chunks) {
    await fetch(
      "https://api.telegram.org/bot" +
      env.TELEGRAM_BOT_TOKEN +
      "/sendMessage",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          chat_id: chatId,
          text: chunk
        })
      }
    );
  }
}
