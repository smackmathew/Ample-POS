import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  // Import files (CSV exports from another POS) can be several megabytes.
  experimental: {
    serverActions: { bodySizeLimit: '12mb' },
    // Requests passed on to the API at /api (the Migration Assistant, devices) were cut off
    // after Next's default 30 seconds with a bare 500, which a big migration's report takes
    // longer than. Just under Cloudflare's 100-second limit in front of the site.
    proxyTimeout: 95_000,
  },
  // In the single-container deployment the API listens privately; devices and
  // webhooks reach it through the web app's public address at /api.
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${process.env.INTERNAL_API_URL ?? 'http://127.0.0.1:4000'}/:path*` }];
  },
};

export default nextConfig;
