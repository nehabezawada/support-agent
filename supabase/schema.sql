-- Run once in the Supabase SQL editor.
create extension if not exists vector;

-- Policy chunks for RAG
create table if not exists documents (
  id text primary key,
  source text not null,          -- file name, e.g. refunds.md
  section text not null,         -- heading path, e.g. "Refund Policy > Pro"
  tier text not null default 'all', -- 'all' | 'free' | 'pro' | 'enterprise'
  content text not null,
  embedding vector(1536) not null
);

create index if not exists documents_embedding_idx
  on documents using hnsw (embedding vector_cosine_ops);

-- Cosine-similarity search, optionally restricted to a tier (+ 'all' docs)
create or replace function match_documents(
  query_embedding vector(1536),
  match_count int default 5,
  tier_filter text default null
)
returns table (id text, source text, section text, tier text, content text, similarity float)
language sql stable
set search_path = public, extensions
as $$
  select d.id, d.source, d.section, d.tier, d.content,
         1 - (d.embedding <=> query_embedding) as similarity
  from documents d
  -- tier-specific guides only once the customer's tier is known
  where d.tier = 'all' or (tier_filter is not null and d.tier = tier_filter)
  order by d.embedding <=> query_embedding
  limit match_count;
$$;

-- Session memory shared by chat + voice
create table if not exists sessions (
  id text primary key,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists messages (
  id bigserial primary key,
  session_id text not null references sessions(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  channel text not null check (channel in ('chat', 'voice')),
  content text not null,
  created_at timestamptz not null default now()
);

create index if not exists messages_session_idx on messages(session_id, created_at);

-- Server-only access: RLS on with no policies blocks the public anon key;
-- the app uses the service-role key, which bypasses RLS.
alter table documents enable row level security;
alter table sessions enable row level security;
alter table messages enable row level security;
