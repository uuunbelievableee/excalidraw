import { handleVscodeSessionRequest } from "./session-service";
import { getVscodeSessionProvider } from "./provider";

type ApiRequest = {
  method?: string;
  body?: unknown;
};

type ApiResponse = {
  setHeader(name: string, value: string): void;
  status(code: number): ApiResponse;
  json(value: unknown): void;
};

export default async function handler(req: ApiRequest, res: ApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  const result = await handleVscodeSessionRequest(
    req.method,
    req.body,
    getVscodeSessionProvider(process.env),
  );

  if (result.statusCode === 405) {
    res.setHeader("Allow", "POST");
  }

  return res.status(result.statusCode).json(result.body);
}
