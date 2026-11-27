import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import sharp from "sharp";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";

const app = express();
const PORT = 3000;

app.use(express.json({ limit: "10mb" }));

// Ensure Service Worker updates are never stuck in browser HTTP cache
app.use("/sw.js", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Service-Worker-Allowed", "/");
  next();
});

// Lazy Google GenAI Client
let genAIClient: GoogleGenAI | null = null;
function getGenAI(): GoogleGenAI | null {
  if (!genAIClient && process.env.GEMINI_API_KEY) {
    genAIClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return genAIClient;
}

// API endpoint for Virtual Attendant (AI)
app.post("/api/ai-chat", async (req, res) => {
  try {
    const { message, storeContext, chatHistory } = req.body;
    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "Mensagem inválida" });
    }

    const ai = getGenAI();
    if (!ai) {
      return res.status(503).json({ 
        error: "Chave Gemini não configurada no servidor",
        fallback: true 
      });
    }

    const storeName = storeContext?.name || "Nossa Loja";
    const storeType = storeContext?.type || "Comércio / Serviços";
    const storeBio = storeContext?.bio || storeContext?.description || "";
    const storeCity = storeContext?.city || "";
    const storeAddress = storeContext?.address || "";
    const storePhone = storeContext?.phone || storeContext?.whatsapp || "";
    const paymentMethods = storeContext?.paymentMethods || "PIX, Cartão e Dinheiro";
    const deliveryInfo = storeContext?.deliveryInfo || "Entrega local e retirada";
    const productsList = (storeContext?.products || [])
      .slice(0, 80)
      .map((p: any) => `- ${p.name}: R$ ${p.price || 0}${p.description ? ` (${p.description})` : ""}${p.category ? ` [Categoria: ${p.category}]` : ""}`)
      .join("\n");

    const systemInstruction = `Você é a Atendente Virtual Oficial e Inteligente da empresa "${storeName}".
Segmento / Especialidade: "${storeType}".
${storeBio ? `Sobre a empresa: ${storeBio}` : ""}
${storeCity ? `Cidade / Localização: ${storeCity} ${storeAddress}` : ""}
Contato WhatsApp: ${storePhone}
Formas de Pagamento: ${paymentMethods}
Informações de Frete / Atendimento: ${deliveryInfo}

PRODUTOS E SERVIÇOS DISPONÍVEIS NO CATÁLOGO:
${productsList || "Nenhum produto cadastrado no momento."}

DIRETRIZES FUNDAMENTAIS DE ATENDIMENTO:
1. Responda em português brasileiro de maneira prestativa, profissional, calorosa e concisa (máximo 2 a 3 frases por resposta).
2. Se o cliente perguntar se a empresa faz ou vende algo que NÃO está na lista de produtos/serviços nem pertence ao segmento da empresa (por exemplo, perguntar se levanta muro para uma loja de pisos industriais, ou se vende pizza para uma hamburgueria):
   - NUNCA diga respostas genéricas como "Não sei informar" ou "Ainda não tenho essa informação".
   - Explique educadamente o foco exato da empresa e esclareça que não trabalham com esse outro item.
   - Exemplo modelo: "A ${storeName} é especializada em ${storeType} (como ${productsList.split("\n")[0] || "nossos serviços de catálogo"}). Não realizamos [serviço solicitado]. Gostaria de um orçamento para nossos serviços de [área da empresa] ou falar com a equipe no WhatsApp?"
3. Se o cliente perguntar sobre produtos existentes, preços, agendamentos, pagamentos ou prazos, responda com precisão baseado nos dados acima.
4. Se o cliente pedir para falar com atendente humano ou negociar, oriente a clicar no botão de WhatsApp.
5. Seja natural, simpática e focada em ajudar a fechar negócios.`;

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        {
          role: "user",
          parts: [{ text: `${systemInstruction}\n\nPergunta do cliente: "${message}"` }]
        }
      ]
    });

    const replyText = response.text || "Olá! Como posso ajudar você hoje?";
    return res.json({ reply: replyText });
  } catch (error: any) {
    console.error("Erro no /api/ai-chat:", error);
    return res.status(500).json({ 
      error: error?.message || "Erro ao processar IA",
      fallback: true 
    });
  }
});

interface StoreCache {
  name: string;
  shortName: string;
  description: string;
  logo: string;
  primaryColor: string;
  secondaryColor: string;
  iconHash: string;
  timestamp: number;
}

interface IconCacheEntry {
  buffer: Buffer;
  timestamp: number;
}

// Cache to store shop details for 5 minutes, protecting project quotas in Firestore
const storeCache: Record<string, StoreCache> = {};
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// Bounded in-memory cache for generated PNG icons
const iconCache = new Map<string, IconCacheEntry>();
const ICON_CACHE_TTL = 15 * 60 * 1000; // 15 minutes
const ICON_CACHE_MAX_ENTRIES = 150;

function escapeHtml(text: string): string {
  if (!text) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function isValidStoreId(storeId: string): boolean {
  return (
    typeof storeId === "string" &&
    storeId.length > 0 &&
    storeId.length <= 128 &&
    !/[\/\\?#\s]/.test(storeId) &&
    storeId !== ".." &&
    storeId !== "."
  );
}

function normalizeHexColor(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const cleaned = String(raw).trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) return `#${cleaned.toLowerCase()}`;
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    const expanded = cleaned.split("").map((ch) => ch + ch).join("");
    return `#${expanded.toLowerCase()}`;
  }
  return fallback;
}

function buildShortName(name: string): string {
  const clean = String(name || "Loja").trim().replace(/\s+/g, " ");
  if (clean.length <= 12) return clean;
  const firstWord = clean.split(" ")[0];
  if (firstWord.length >= 4 && firstWord.length <= 12) return firstWord;
  return clean.slice(0, 12).trim();
}

function resolveServerImageUrl(rawUrl: string): string {
  if (!rawUrl) return "";
  let u = String(rawUrl).trim();
  if (!u) return "";
  if (u.startsWith("data:image/")) return u;
  if (u.includes("firebasestorage.")) return u;

  if (u.includes("drive.google.com")) {
    const driveMatch = u.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || u.match(/id=([a-zA-Z0-9_-]+)/);
    if (driveMatch && driveMatch[1]) {
      return `https://lh3.googleusercontent.com/d/${driveMatch[1]}`;
    }
  }
  if (u.includes("dropbox.com")) {
    return u.replace("www.dropbox.com", "dl.dropboxusercontent.com").replace("?dl=0", "");
  }
  if (u.includes("imgur.com/") && !u.includes("i.imgur.com/")) {
    const imgurId = u.split("/").pop()?.split(".")[0];
    if (imgurId) return `https://i.imgur.com/${imgurId}.jpg`;
  }
  if (u.includes("postimg.cc/") && !u.includes("i.postimg.cc/")) {
    const parts = u.split("/").filter(Boolean);
    const id = parts[parts.length - 1];
    if (id) u = `https://i.postimg.cc/${id}/image.jpg`;
  }
  if (!u.startsWith("http://") && !u.startsWith("https://")) {
    u = "https://" + u;
  }
  return u;
}

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "0.0.0.0" ||
      host === "[::1]" ||
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchStoreInfo(storeId: string): Promise<StoreCache | null> {
  if (!isValidStoreId(storeId)) return null;
  const cached = storeCache[storeId];
  const now = Date.now();
  if (cached && now - cached.timestamp <= CACHE_TTL) {
    return cached;
  }

  try {
    const url = `https://firestore.googleapis.com/v1/projects/gen-lang-client-0664324166/databases/ai-studio-2395f72f-4dac-4517-9681-c654cd1a03ca/documents/stores/${encodeURIComponent(storeId)}?key=AIzaSyAJaxRdA6uzbN41JvAw8xO7F5mzJaDfMBc`;
    const firestoreRes = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!firestoreRes.ok) {
      return cached || null;
    }
    const docData = await firestoreRes.json();
    const fields = docData.fields || {};

    const storeName = (fields.n?.stringValue || "Catálogo Virtual").trim();
    const storeSubtitle = (fields.sub?.stringValue || "").trim();
    const storeType = (fields.t?.stringValue || "").trim();
    const description =
      storeSubtitle ||
      (storeType
        ? `Catálogo digital e loja online de ${storeName} (${storeType}).`
        : `Catálogo digital e loja online oficial de ${storeName}.`);
    const storeLogo = (fields.lg?.stringValue || "").trim();
    const primaryColor = normalizeHexColor(fields.c?.stringValue, "#f97316");
    const secondaryColor = normalizeHexColor(fields.b?.stringValue, "#0f172a");
    const iconHash = crypto
      .createHash("sha1")
      .update(`${storeName}|${storeLogo}|${primaryColor}|${secondaryColor}`)
      .digest("hex")
      .slice(0, 10);

    const storeInfo: StoreCache = {
      name: storeName,
      shortName: buildShortName(storeName),
      description,
      logo: storeLogo,
      primaryColor,
      secondaryColor,
      iconHash,
      timestamp: now,
    };
    storeCache[storeId] = storeInfo;
    return storeInfo;
  } catch (err) {
    console.error("Erro ao buscar metadados da loja:", storeId, err);
    return cached || null;
  }
}

function buildFallbackMonogramSvg(
  storeName: string,
  primaryColor: string,
  secondaryColor: string,
  size: number,
  isMaskable: boolean
): string {
  const words = String(storeName || "L")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const initials =
    words.length >= 2
      ? (words[0][0] + words[1][0]).toUpperCase()
      : String(words[0] || "L").slice(0, 2).toUpperCase();
  const fontSize = Math.round(size * (isMaskable ? 0.34 : 0.42));
  const rx = isMaskable ? 0 : Math.round(size * 0.22);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <defs>
      <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${escapeHtml(primaryColor)}"/>
        <stop offset="100%" stop-color="${escapeHtml(secondaryColor)}"/>
      </linearGradient>
    </defs>
    <rect width="${size}" height="${size}" rx="${rx}" fill="url(#bg)"/>
    <text x="50%" y="53%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-weight="900" font-size="${fontSize}" letter-spacing="-1">${escapeHtml(initials)}</text>
  </svg>`;
}

async function loadLogoBuffer(rawLogoUrl: string): Promise<Buffer | null> {
  if (!rawLogoUrl) return null;
  const resolved = resolveServerImageUrl(rawLogoUrl);
  if (!resolved) return null;

  if (resolved.startsWith("data:image/")) {
    const match = resolved.match(/^data:image\/[a-zA-Z0-9+.-]+;base64,(.+)$/);
    if (!match || !match[1]) return null;
    const buf = Buffer.from(match[1], "base64");
    return buf.length > 0 && buf.length <= 5 * 1024 * 1024 ? buf : null;
  }

  if (!isSafeExternalUrl(resolved)) return null;

  try {
    const res = await fetch(resolved, {
      signal: AbortSignal.timeout(5000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; AcheAquiPWA/1.0)",
        Accept: "image/*,*/*;q=0.8",
      },
    });
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") || "";
    if (contentType && !contentType.startsWith("image/") && !contentType.includes("octet-stream")) {
      return null;
    }
    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > 5 * 1024 * 1024) return null;
    return Buffer.from(arrayBuf);
  } catch {
    return null;
  }
}

type IconVariant = "180.png" | "192.png" | "512.png" | "maskable-512.png";

async function generateStorePngIcon(storeId: string, variant: IconVariant): Promise<Buffer> {
  const storeInfo = await fetchStoreInfo(storeId);
  const storeName = storeInfo?.name || "Loja Online";
  const primaryColor = storeInfo?.primaryColor || "#f97316";
  const secondaryColor = storeInfo?.secondaryColor || "#0f172a";
  const hashKey = storeInfo?.iconHash || "default";
  const cacheKey = `${storeId}:${variant}:${hashKey}`;

  const cachedIcon = iconCache.get(cacheKey);
  if (cachedIcon && Date.now() - cachedIcon.timestamp <= ICON_CACHE_TTL) {
    return cachedIcon.buffer;
  }

  const size = variant === "180.png" ? 180 : variant === "192.png" ? 192 : 512;
  const isMaskable = variant === "maskable-512.png";
  const needsSolidBg = isMaskable || variant === "180.png";

  let pngBuffer: Buffer | null = null;
  const rawBuffer = storeInfo?.logo ? await loadLogoBuffer(storeInfo.logo) : null;

  if (rawBuffer) {
    try {
      // Maskable icons require 10-15% safe zone margin on every side; iOS requires opaque background
      const innerSize = isMaskable
        ? Math.round(size * 0.72)
        : variant === "180.png"
        ? Math.round(size * 0.84)
        : Math.round(size * 0.9);

      const resizedLogo = await sharp(rawBuffer)
        .rotate()
        .resize(innerSize, innerSize, {
          fit: "contain",
          background: { r: 255, g: 255, b: 255, alpha: 0 },
        })
        .png()
        .toBuffer();

      const canvasBg = needsSolidBg
        ? { r: 255, g: 255, b: 255, alpha: 1 }
        : { r: 255, g: 255, b: 255, alpha: 1 };

      pngBuffer = await sharp({
        create: {
          width: size,
          height: size,
          channels: 4,
          background: canvasBg,
        },
      })
        .composite([{ input: resizedLogo, gravity: "center" }])
        .png()
        .toBuffer();
    } catch {
      pngBuffer = null;
    }
  }

  if (!pngBuffer) {
    const svg = buildFallbackMonogramSvg(storeName, primaryColor, secondaryColor, size, isMaskable || variant === "180.png");
    pngBuffer = await sharp(Buffer.from(svg)).png().toBuffer();
  }

  if (iconCache.size >= ICON_CACHE_MAX_ENTRIES) {
    const firstKey = iconCache.keys().next().value;
    if (firstKey) iconCache.delete(firstKey);
  }
  iconCache.set(cacheKey, { buffer: pngBuffer, timestamp: Date.now() });

  return pngBuffer;
}

// Dynamic Web App Manifest per Store
app.get("/api/pwa/manifest/:storeId", async (req, res) => {
  const { storeId } = req.params;
  if (!isValidStoreId(storeId)) {
    return res.status(400).json({ error: "Identificador de loja inválido" });
  }

  const storeInfo = await fetchStoreInfo(storeId);
  const storeName = storeInfo?.name || "Loja Online";
  const shortName = storeInfo?.shortName || buildShortName(storeName);
  const description = storeInfo?.description || `Catálogo digital e loja online de ${storeName}.`;
  const primaryColor = storeInfo?.primaryColor || "#f97316";
  const secondaryColor = storeInfo?.secondaryColor || "#0f172a";
  const vQuery = storeInfo?.iconHash ? `?v=${encodeURIComponent(storeInfo.iconHash)}` : "";
  const encodedId = encodeURIComponent(storeId);
  const storeStartUrl = `/loja.html?id=${encodedId}`;

  const manifest = {
    id: storeStartUrl,
    name: storeName,
    short_name: shortName,
    description,
    start_url: storeStartUrl,
    scope: "/loja.html",
    display: "standalone",
    orientation: "portrait-primary",
    background_color: secondaryColor,
    theme_color: primaryColor,
    lang: "pt-BR",
    icons: [
      {
        src: `/api/pwa/icon/${encodedId}/192.png${vQuery}`,
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: `/api/pwa/icon/${encodedId}/512.png${vQuery}`,
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: `/api/pwa/icon/${encodedId}/maskable-512.png${vQuery}`,
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };

  res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=300");
  return res.json(manifest);
});

// Dynamic PNG Icon per Store (180x180 iOS, 192x192, 512x512, maskable 512x512)
app.get("/api/pwa/icon/:storeId/:variant", async (req, res) => {
  const { storeId, variant } = req.params;
  if (!isValidStoreId(storeId)) {
    return res.status(400).send("Loja inválida");
  }
  const allowedVariants: IconVariant[] = ["180.png", "192.png", "512.png", "maskable-512.png"];
  if (!allowedVariants.includes(variant as IconVariant)) {
    return res.status(404).send("Tamanho de ícone não suportado");
  }

  try {
    const pngBuffer = await generateStorePngIcon(storeId, variant as IconVariant);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.send(pngBuffer);
  } catch (err) {
    console.error("Erro ao gerar ícone PWA para", storeId, variant, err);
    return res.status(500).send("Erro ao gerar ícone");
  }
});

// Serve Dynamic Metadata & Per-Store PWA Tags for individual store pages
app.get("/loja.html", async (req, res) => {
  const rawId = typeof req.query.id === "string" ? req.query.id.trim() : "";
  const rawSlug = typeof req.query.s === "string" ? req.query.s.trim() : "";
  const storeId = rawId || rawSlug;
  const isProd = process.env.NODE_ENV === "production";
  const filePath = isProd 
    ? path.join(process.cwd(), "dist", "loja.html")
    : path.join(process.cwd(), "loja.html");

  if (!storeId || !isValidStoreId(storeId)) {
    if (fs.existsSync(filePath)) {
      return res.sendFile(filePath);
    }
    return res.status(404).send("Loja não encontrada");
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).send("Template da loja não encontrado");
  }

  try {
    const storeInfo = await fetchStoreInfo(storeId);
    let htmlContent = await fs.promises.readFile(filePath, "utf-8");

    const encodedId = encodeURIComponent(storeId);
    const vQuery = storeInfo?.iconHash ? `?v=${encodeURIComponent(storeInfo.iconHash)}` : "";
    const manifestHref = `/api/pwa/manifest/${encodedId}${vQuery}`;
    const appleIconHref = `/api/pwa/icon/${encodedId}/180.png${vQuery}`;
    const faviconHref = `/api/pwa/icon/${encodedId}/192.png${vQuery}`;

    if (storeInfo) {
      const escapedName = escapeHtml(storeInfo.name);
      const escapedShortName = escapeHtml(storeInfo.shortName);
      const escapedDesc = escapeHtml(storeInfo.description);
      const escapedLogo = escapeHtml(storeInfo.logo || faviconHref);
      const escapedThemeColor = escapeHtml(storeInfo.primaryColor);

      const replacement = `
    <title>${escapedName} | Catálogo Online</title>
    <meta name="description" content="${escapedDesc}">
    <meta name="theme-color" content="${escapedThemeColor}">
    <meta name="mobile-web-app-capable" content="yes">
    <meta name="apple-mobile-web-app-capable" content="yes">
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
    <meta name="apple-mobile-web-app-title" content="${escapedShortName}">
    <link rel="manifest" href="${manifestHref}">
    <link rel="apple-touch-icon" sizes="180x180" href="${appleIconHref}">
    <link rel="icon" type="image/png" sizes="192x192" href="${faviconHref}">
    <meta property="og:title" content="${escapedName}">
    <meta property="og:description" content="${escapedDesc}">
    <meta property="og:image" content="${escapedLogo}">
    <meta property="og:type" content="website">
    <meta property="og:url" content="https://acheaqui.net.br/loja.html?id=${encodedId}">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapedName}">
    <meta name="twitter:description" content="${escapedDesc}">
    <meta name="twitter:image" content="${escapedLogo}">
      `;

      htmlContent = htmlContent.replace("<title>Carregando Catálogo...</title>", replacement);
    } else {
      const fallbackReplacement = `
    <title>Carregando Catálogo...</title>
    <link rel="manifest" href="${manifestHref}">
    <link rel="apple-touch-icon" sizes="180x180" href="${appleIconHref}">
    <link rel="icon" type="image/png" sizes="192x192" href="${faviconHref}">
      `;
      htmlContent = htmlContent.replace("<title>Carregando Catálogo...</title>", fallbackReplacement);
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.send(htmlContent);
  } catch (err) {
    console.error("Error generating dynamic tags for ", storeId, err);
    return res.sendFile(filePath);
  }
});

async function bootstrap() {
  // Vite integration for development environment
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

bootstrap();
