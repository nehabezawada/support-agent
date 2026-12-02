/** @type {import('next').NextConfig} */
const nextConfig = {
  // Policy markdown is read at runtime for the in-memory RAG fallback.
  outputFileTracingIncludes: { "/api/**": ["./data/policies/**"] },
};

export default nextConfig;
