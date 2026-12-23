import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { TOKEN_COOKIE } from '@/lib/api';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** Serves the business logo to a signed-in member, with their session; the API checks membership. */
export async function GET(_: Request, { params }: { params: Promise<{ tenantId: string }> }) {
  const { tenantId } = await params;
  const token = (await cookies()).get(TOKEN_COOKIE)?.value;
  if (!token) return new NextResponse('Not found', { status: 404 });
  const res = await fetch(`${API_URL}/tenant/logo`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Tenant-Id': tenantId },
    cache: 'no-store',
  });
  const type = res.headers.get('content-type')?.split(';')[0] ?? '';
  if (!res.ok || !IMAGE_TYPES.has(type)) return new NextResponse('Not found', { status: 404 });
  return new NextResponse(res.body, {
    headers: {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=300',
      'Content-Security-Policy': "default-src 'none'",
    },
  });
}
