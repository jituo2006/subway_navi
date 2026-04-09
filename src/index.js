const http = require("http");
const { queryRoute } = require("./queryRoute");

const PORT = process.env.PORT || 3000;

function buildRequestId() {
  return `req_${Date.now()}`;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
  });
  res.end(JSON.stringify(payload));
}

function sendSseHeaders(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
  });
}

function readJsonBody(req, callback) {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    try {
      callback(null, body ? JSON.parse(body) : {});
    } catch (err) {
      callback(err);
    }
  });
}

function normalizeEndpoint(endpoint) {
  return String(endpoint || "").replace(/\/+$/, "");
}

function ensureV1(endpoint) {
  const clean = normalizeEndpoint(endpoint);
  if (!clean) return "";
  return clean.endsWith("/v1") ? clean : `${clean}/v1`;
}

function logRequest(req) {
  console.log(`[request] ${req.method} ${req.url}`);
}

async function forwardSseResponse(upstreamResp, res) {
  if (!upstreamResp.body) {
    sendSseHeaders(res);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  sendSseHeaders(res);
  const reader = upstreamResp.body.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(decoder.decode(value, { stream: true }));
  }
  res.end();
}

const server = http.createServer((req, res) => {
  logRequest(req);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
    });
    res.end();
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    console.log("[health] ok");
    return sendJson(res, 200, { ok: true, service: "metro-backend" });
  }

  if (req.method === "POST" && req.url === "/api/llm/models") {
    readJsonBody(req, async (parseErr, data) => {
      if (parseErr) {
        return sendJson(res, 400, { requestId: buildRequestId(), error: "invalid json body" });
      }
      const endpoint = ensureV1(data.endpoint);
      const apiKey = data.apiKey || "";
      if (!endpoint) {
        return sendJson(res, 400, { requestId: buildRequestId(), error: "endpoint is required" });
      }
      try {
        const upstream = await fetch(`${endpoint}/models`, {
          method: "GET",
          headers: {
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
          }
        });
        const text = await upstream.text();
        let payload = {};
        try {
          payload = text ? JSON.parse(text) : {};
        } catch (e) {
          payload = { raw: text };
        }
        return sendJson(res, upstream.status, payload);
      } catch (err) {
        return sendJson(res, 502, {
          requestId: buildRequestId(),
          error: err instanceof Error ? err.message : "upstream request failed"
        });
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/llm/chat") {
    readJsonBody(req, async (parseErr, data) => {
      if (parseErr) {
        return sendJson(res, 400, { requestId: buildRequestId(), error: "invalid json body" });
      }
      const endpoint = ensureV1(data.endpoint);
      const apiKey = data.apiKey || "";
      const model = data.model || "qwen2.5-32b-instruct";
      const messages = Array.isArray(data.messages) ? data.messages : [];
      const stream = data.stream !== false;
      if (!endpoint) {
        return sendJson(res, 400, { requestId: buildRequestId(), error: "endpoint is required" });
      }
      try {
        const upstream = await fetch(`${endpoint}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
          },
          body: JSON.stringify({
            model,
            messages,
            stream,
            ...(typeof data.max_tokens === "number" ? { max_tokens: data.max_tokens } : {})
          })
        });
        if (stream) {
          return forwardSseResponse(upstream, res);
        }
        const text = await upstream.text();
        let payload = {};
        try {
          payload = text ? JSON.parse(text) : {};
        } catch (e) {
          payload = { raw: text };
        }
        return sendJson(res, upstream.status, payload);
      } catch (err) {
        return sendJson(res, 502, {
          requestId: buildRequestId(),
          error: err instanceof Error ? err.message : "upstream request failed"
        });
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/api/route") {
    readJsonBody(req, (parseErr, data) => {
      if (parseErr) {
        return sendJson(res, 400, {
          requestId: buildRequestId(),
          error: "invalid json body"
        });
      }

      const routeResult = queryRoute(data.origin, data.destination, {
        algorithm: data.algorithm
      });

      console.log(
        `[route] origin=${data.origin || ""} destination=${data.destination || ""} algorithm=${
          data.algorithm || "astar"
        } routes=${Array.isArray(routeResult.routes) ? routeResult.routes.length : 0} error=${
          routeResult.error || ""
        }`
      );

      return sendJson(res, 200, {
        requestId: buildRequestId(),
        ...routeResult
      });
    });
    return;
  }

  sendJson(res, 404, {
    requestId: buildRequestId(),
    error: "not found"
  });
  console.log("[response] 404 not found");
});

server.listen(PORT, () => {
  console.log(`[metro-backend] listening on http://localhost:${PORT}`);
});
