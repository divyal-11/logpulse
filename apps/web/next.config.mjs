/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@logpulse/schema', '@logpulse/database'],
  serverExternalPackages: ['pg', 'ioredis']
};

export default nextConfig;
