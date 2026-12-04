-- Reproducible foundation for Forum Intelligence / Knowledge Hub.
-- This migration intentionally sorts before the existing 20260713040000 hardening migration.

ALTER TABLE public.forum_user_stats
  ADD COLUMN IF NOT EXISTS authority_score numeric DEFAULT 0,
  ADD COLUMN IF NOT EXISTS authority_tier text DEFAULT 'reader',
  ADD COLUMN IF NOT EXISTS content_quality_avg numeric DEFAULT 0,
  ADD COLUMN IF NOT EXISTS citations_received integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mentorship_score numeric DEFAULT 0,
  ADD COLUMN IF NOT EXISTS expertise_tags text[] DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS can_create_articles boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS can_boost_topics boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS authority_updated_at timestamptz;

CREATE TABLE IF NOT EXISTS public.forum_hub_config (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  label text,
  description text,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.forum_knowledge_articles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_topic_id uuid REFERENCES public.forum_topics(id) ON DELETE SET NULL,
  title text NOT NULL,
  summary text NOT NULL,
  content text NOT NULL,
  content_html text,
  category text NOT NULL DEFAULT 'guide',
  difficulty text DEFAULT 'intermediate',
  tags text[] DEFAULT '{}',
  expertise_area text,
  status text NOT NULL DEFAULT 'draft',
  is_featured boolean DEFAULT false,
  is_pinned boolean DEFAULT false,
  author_id uuid NOT NULL,
  curator_id uuid,
  curated_at timestamptz,
  views_count integer DEFAULT 0,
  likes_count integer DEFAULT 0,
  citations_count integer DEFAULT 0,
  quality_score numeric(4,2) DEFAULT 0,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  published_at timestamptz,
  CONSTRAINT forum_kb_status_check CHECK (status IN ('draft', 'published', 'archived')),
  CONSTRAINT forum_kb_difficulty_check CHECK (difficulty IN ('beginner', 'intermediate', 'advanced', 'expert'))
);

CREATE TABLE IF NOT EXISTS public.forum_citations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL REFERENCES public.forum_knowledge_articles(id) ON DELETE CASCADE,
  citing_topic_id uuid REFERENCES public.forum_topics(id) ON DELETE CASCADE,
  citing_post_id uuid REFERENCES public.forum_posts(id) ON DELETE CASCADE,
  cited_by uuid NOT NULL,
  created_at timestamptz DEFAULT now(),
  UNIQUE(article_id, citing_topic_id),
  UNIQUE(article_id, citing_post_id),
  CHECK (num_nonnulls(citing_topic_id, citing_post_id) = 1)
);

CREATE TABLE IF NOT EXISTS public.forum_content_quality (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content_type text NOT NULL CHECK (content_type IN ('topic', 'post')),
  content_id uuid NOT NULL,
  author_id uuid NOT NULL,
  depth_score numeric(4,2) DEFAULT 0,
  usefulness_score numeric(4,2) DEFAULT 0,
  engagement_score numeric(4,2) DEFAULT 0,
  uniqueness_score numeric(4,2) DEFAULT 0,
  overall_quality numeric(4,2) DEFAULT 0,
  word_count integer DEFAULT 0,
  has_code_blocks boolean DEFAULT false,
  has_images boolean DEFAULT false,
  has_links boolean DEFAULT false,
  weighted_votes numeric DEFAULT 0,
  solution_bonus numeric DEFAULT 0,
  computed_at timestamptz DEFAULT now(),
  UNIQUE(content_type, content_id)
);

CREATE TABLE IF NOT EXISTS public.forum_topic_boosts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL REFERENCES public.forum_topics(id) ON DELETE CASCADE,
  boosted_by uuid NOT NULL,
  boost_type text NOT NULL DEFAULT 'standard' CHECK (boost_type IN ('standard', 'premium', 'mega')),
  credits_spent integer NOT NULL DEFAULT 0 CHECK (credits_spent >= 0),
  boost_multiplier numeric(3,1) DEFAULT 1.5,
  starts_at timestamptz DEFAULT now(),
  ends_at timestamptz NOT NULL,
  is_active boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  CHECK (ends_at > starts_at)
);

CREATE TABLE IF NOT EXISTS public.forum_premium_content (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL UNIQUE REFERENCES public.forum_topics(id) ON DELETE CASCADE,
  author_id uuid NOT NULL,
  price_credits integer NOT NULL DEFAULT 0 CHECK (price_credits > 0),
  preview_length integer DEFAULT 500 CHECK (preview_length BETWEEN 0 AND 10000),
  is_active boolean DEFAULT true,
  purchases_count integer DEFAULT 0,
  revenue_total integer DEFAULT 0,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.forum_content_purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL REFERENCES public.forum_topics(id) ON DELETE CASCADE,
  buyer_id uuid NOT NULL,
  price_paid integer NOT NULL CHECK (price_paid >= 0),
  purchased_at timestamptz DEFAULT now(),
  UNIQUE(topic_id, buyer_id)
);

CREATE TABLE IF NOT EXISTS public.forum_similar_topics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic_a_id uuid NOT NULL REFERENCES public.forum_topics(id) ON DELETE CASCADE,
  topic_b_id uuid NOT NULL REFERENCES public.forum_topics(id) ON DELETE CASCADE,
  similarity_score numeric(4,3) NOT NULL CHECK (similarity_score BETWEEN 0 AND 1),
  computed_at timestamptz DEFAULT now(),
  UNIQUE(topic_a_id, topic_b_id),
  CHECK (topic_a_id <> topic_b_id)
);

CREATE TABLE IF NOT EXISTS public.forum_topic_clusters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text,
  category text,
  topic_count integer DEFAULT 0,
  avg_quality numeric(4,2) DEFAULT 0,
  representative_topic_id uuid REFERENCES public.forum_topics(id) ON DELETE SET NULL,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.forum_topic_cluster_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cluster_id uuid NOT NULL REFERENCES public.forum_topic_clusters(id) ON DELETE CASCADE,
  topic_id uuid NOT NULL REFERENCES public.forum_topics(id) ON DELETE CASCADE,
  similarity_score numeric(4,3) DEFAULT 0,
  created_at timestamptz DEFAULT now(),
  UNIQUE(cluster_id, topic_id)
);

CREATE INDEX IF NOT EXISTS idx_forum_kb_status ON public.forum_knowledge_articles(status);
CREATE INDEX IF NOT EXISTS idx_forum_kb_category ON public.forum_knowledge_articles(category);
CREATE INDEX IF NOT EXISTS idx_forum_kb_author ON public.forum_knowledge_articles(author_id);
CREATE INDEX IF NOT EXISTS idx_forum_kb_quality ON public.forum_knowledge_articles(quality_score DESC);
CREATE INDEX IF NOT EXISTS idx_forum_cq_author ON public.forum_content_quality(author_id);
CREATE INDEX IF NOT EXISTS idx_forum_cq_quality ON public.forum_content_quality(overall_quality DESC);
CREATE INDEX IF NOT EXISTS idx_forum_boosts_topic ON public.forum_topic_boosts(topic_id);
CREATE INDEX IF NOT EXISTS idx_forum_boosts_active ON public.forum_topic_boosts(is_active, ends_at) WHERE is_active;
CREATE INDEX IF NOT EXISTS idx_forum_similar_a ON public.forum_similar_topics(topic_a_id);
CREATE INDEX IF NOT EXISTS idx_forum_similar_b ON public.forum_similar_topics(topic_b_id);

INSERT INTO public.forum_hub_config(key, value, label, description) VALUES
('authority', '{"reader_min":0,"contributor_min":30,"mentor_min":100,"moderator_min":200,"vote_weight_reader":1,"vote_weight_contributor":1.5,"vote_weight_mentor":2,"vote_weight_moderator":3,"recalc_interval_hours":6}', 'Authority Engine', 'Tier thresholds and vote weights'),
('knowledge_base', '{"auto_promote_quality_min":8,"min_word_count_article":200,"difficulty_levels":["beginner","intermediate","advanced","expert"],"article_categories":["guide","tutorial","case-study","prompt-engineering","mixing","mastering","theory","news"]}', 'Knowledge Base', 'Article promotion and categorization'),
('economy', '{"boost_standard_cost":5,"boost_premium_cost":15,"boost_mega_cost":30,"boost_standard_hours":24,"boost_premium_hours":72,"boost_mega_hours":168,"premium_min_authority":50,"author_revenue_share":0.7}', 'Forum Economy', 'Boost costs and premium content'),
('semantic', '{"similarity_threshold":0.25,"max_similar_topics":5,"cluster_min_topics":3,"auto_suggest_on_create":true}', 'Semantic Intelligence', 'Clustering and deduplication'),
('quality', '{"min_quality_for_kb":7,"solution_bonus":5,"code_block_bonus":2,"image_bonus":1.5,"link_bonus":1,"quality_weights":{"depth":0.3,"usefulness":0.35,"engagement":0.2,"uniqueness":0.15}}', 'Content Quality', 'Quality scoring parameters')
ON CONFLICT (key) DO NOTHING;
