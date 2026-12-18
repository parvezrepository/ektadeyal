import { handleApiRequest } from "../../../lib/server";

export async function GET(request: Request): Promise<Response> {
  return handleApiRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleApiRequest(request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleApiRequest(request);
}

export async function PATCH(request: Request): Promise<Response> {
  return handleApiRequest(request);
}
