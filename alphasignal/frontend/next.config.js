/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'export', // static export -> deployed to S3 + CloudFront
  images: { unoptimized: true },
};

module.exports = nextConfig;
