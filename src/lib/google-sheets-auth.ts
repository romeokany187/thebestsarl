import { createSign } from "crypto";

function base64UrlEncode(value: string | Buffer) {
  return Buffer.from(value).toString("base64url");
}

function normalizePrivateKey(raw: string) {
  return raw.replace(/\\n/g, "\n").trim();
}

export function getGoogleSheetsServiceAccountConfig() {
  const clientEmail = (process.env.GOOGLE_SHEETS_CLIENT_EMAIL ?? "").trim();
  const privateKey = normalizePrivateKey(process.env.GOOGLE_SHEETS_PRIVATE_KEY ?? "");
  const spreadsheetId = (process.env.GOOGLE_SHEETS_SPREADSHEET_ID ?? "").trim();
  const sheetName = (process.env.GOOGLE_SHEETS_SHEET_NAME ?? "BILLETTERIE").trim() || "BILLETTERIE";
  const webhookSecret = (process.env.GOOGLE_SHEETS_WEBHOOK_SECRET ?? "").trim();

  return {
    clientEmail,
    privateKey,
    spreadsheetId,
    sheetName,
    webhookSecret,
    configured: Boolean(clientEmail && privateKey && spreadsheetId),
  };
}

let cachedToken: { accessToken: string; expiresAtMs: number } | null = null;

export async function getGoogleSheetsAccessToken(): Promise<string> {
  const { clientEmail, privateKey, configured } = getGoogleSheetsServiceAccountConfig();
  if (!configured) {
    throw new Error(
      "Google Sheets non configuré. Définir GOOGLE_SHEETS_CLIENT_EMAIL, GOOGLE_SHEETS_PRIVATE_KEY et GOOGLE_SHEETS_SPREADSHEET_ID.",
    );
  }

  if (cachedToken && cachedToken.expiresAtMs > Date.now() + 60_000) {
    return cachedToken.accessToken;
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: clientEmail,
    // Lecture BILLETTERIE + écriture RECOUVREMENT_APP
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = `${header}.${claim}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(privateKey, "base64url");
  const assertion = `${unsigned}.${signature}`;

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });

  const body = await response.json().catch(() => null) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  } | null;

  if (!response.ok || !body?.access_token) {
    throw new Error(
      `Auth Google Sheets échouée: ${body?.error_description ?? body?.error ?? response.statusText}`,
    );
  }

  cachedToken = {
    accessToken: body.access_token,
    expiresAtMs: Date.now() + Math.max(60, Number(body.expires_in ?? 3600) - 120) * 1000,
  };

  return cachedToken.accessToken;
}
