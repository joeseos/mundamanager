// Vercel deploys are built in GitHub Actions and uploaded with --prebuilt, so the
// build never sees a Vercel deployment ID. Skew Protection needs one baked in to
// send server actions from open tabs to the deploy they loaded from.
const deploymentId = process.env.GITHUB_RUN_ID
  ? `gh-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`
  : undefined

// /apple-touch-icon.png and its -precomposed and sized (-120x120) variants at the root.
// iOS link previews, bookmarks and crawlers ask for these without reading the page's
// <link rel="apple-touch-icon">, so the same file is served there.
const APPLE_TOUCH_ICON_SOURCE = '/:icon(apple-touch-icon(?:-\\d+x\\d+)?(?:-precomposed)?\\.png)'

/** @type {import('next').NextConfig} */
const nextConfig = {
  deploymentId,
  reactStrictMode: true,
  poweredByHeader: false,
  // SEO optimizations
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
        ],
      },
      // Icons and the manifest are loaded on every page. Without this they are sent with
      // max-age=0, so browsers and Cloudflare check back with Vercel each time.
      ...['/favicon.ico', '/images/:file*', '/site.webmanifest', APPLE_TOUCH_ICON_SOURCE].map((source) => ({
        source,
        headers: [{ key: 'Cache-Control', value: 'public, max-age=86400' }],
      })),
      // Public pages that are the same for every visitor, so Cloudflare may keep them for
      // 5 minutes. Only Cloudflare reads this header; its cache rule limits caching to
      // signed-out page requests. Moderation and New thread pages are left out.
      ...[
        '/about',
        '/api-access',
        '/contact',
        '/contributors',
        '/join-the-team',
        '/merch',
        '/privacy-policy',
        '/reset-password',
        '/sign-in',
        '/sign-up',
        '/terms',
        '/user-guide',
        '/forum',
        '/forum/:category((?!moderation$)[^/]+)',
        '/forum/:category/page/:page',
        '/forum/:category/:thread((?!new$)[^/]+)',
        '/forum/:category/:thread/page/:page',
        '/articles',
        '/articles/:article',
      ].map((source) => ({
        source,
        headers: [{ key: 'Cloudflare-CDN-Cache-Control', value: 'public, max-age=300' }],
      })),
    ];
  },
  async rewrites() {
    return [{ source: APPLE_TOUCH_ICON_SOURCE, destination: '/images/apple-touch-icon.png' }];
  },
  images: {
    unoptimized: true,
    minimumCacheTTL: 3600,
    formats: ['image/avif', 'image/webp'],
    deviceSizes: [640, 750, 828, 1080, 1200, 2000],
    imageSizes: [16, 32, 48, 64, 96, 128, 256],
    qualities: [75, 100],
    dangerouslyAllowSVG: true,
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'res.cloudinary.com',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'iojoritxhpijprgkjfre.supabase.co',
        pathname: '/storage/v1/object/public/**',
      },
    ],
  },
  experimental: {
    optimizePackageImports: ['@/components/ui'],
    authInterrupts: true,
  },
  compiler: {
    removeConsole: process.env.NODE_ENV === 'production',
  },
  compress: true,
  generateEtags: true,
  pageExtensions: ['tsx', 'ts'],
  productionBrowserSourceMaps: false,
}

export default nextConfig
