/**
 * Why a search finds, or does not find, one page: the SQL that looks at the target in the
 * branches of the search, and the reasons. `SearchEngine.diagnose` runs the real search and uses these.
 */
import { vecExpr } from "./vaults.ts";

export type BranchName = "words" | "some_words" | "vector" | "names" | "titles";
/** Why the target is not in a branch. */
export type Reason =
  | "missing_words"      // no part has all the words; `detail`: the words the target never writes
  | "words_apart"        // the target has all the words, in different parts
  | "beyond_candidates"  // it matches, after the last candidate of the branch
  | "one_word"           // the branch needs at least two words
  | "not_needed"         // enough parts have all the words
  | "already_found"      // found with all the words
  | "few_words"          // the words it has weigh too little
  | "no_index"           // the vault has no vector index
  | "model_down"         // the question has no vector
  | "no_vectors"         // the parts of the target wait for their vectors
  | "other_model"        // its vectors come from another model
  | "too_far"            // below the minimum similarity
  | "no_name"            // the question writes no proper name
  | "name_missing"       // the target never writes the names of `detail`
  | "not_a_page"         // documents have no title branch
  | "title_differs";

export interface Branch {
  name: BranchName;
  /** 1 = first; null = not there, for `reason`. */
  position: number | null;
  /** Parts (titles: pages) in the branch. */
  of: number;
  reason: Reason | null;
  detail: string[];
}

export type Outcome = "returned" | "limit" | "budget" | "fusion_limit" | "no_branch" | "vault_filter" | "type_filter" | "source_filter";

export interface Diagnosis {
  target: { id: string; kind: "page" | "source"; title: string; vaultId: string };
  outcome: Outcome;
  /** Place in the final order, also beyond the limit. */
  position: number | null;
  limit: number;
  branches: Branch[];
  fusion: {
    /** Place of the best part after the fusion, of how many, and how many go on. */
    part: number | null;
    parts: number;
    kept: number;
    score: number | null;
    /** The score without the factors. */
    base: number | null;
    factors: { name: "page" | "title" | "name"; value: number }[];
  };
  rerank: { asked: boolean; applied: boolean; before: number | null; after: number | null; top: number };
  vectors: { parts: number; ready: number; otherModel: number };
  /** Models that did not answer: "vector", "rerank". */
  degraded: string[];
}

/** Places of the target in the branches; counts arrive as numbers (::int). */
export interface Ranks {
  words: number | null;
  words_n: number;
  some: number | null;
  some_n: number;
  vector: number | null;
  vector_n: number;
  names: number | null;
  names_n: number;
  title: number | null;
  title_n: number;
  part: number | null;
  parts: number;
}

/** Last part of the search query (after its CTEs), for one page or document. */
export const RANKS_SQL = (target: string) => `
      , mine as (select vault_id, id from chunks where vault_id = any($3) and (page_id = ${target} or source_id = ${target})),
      parts as (select vault_id, id, row_number() over (order by score desc, id) as r from fused)
      select (select min(r) from fts join mine using (vault_id, id))::int as words, (select count(*) from fts)::int as words_n,
             (select min(r) - (select count(*) from fts) from loose join mine using (vault_id, id))::int as some, (select count(*) from loose)::int as some_n,
             (select min(r) from vec join mine using (vault_id, id))::int as vector, (select count(*) from vec)::int as vector_n,
             (select min(r) from names join mine using (vault_id, id))::int as names, (select count(*) from names)::int as names_n,
             (select r from (select page_id, row_number() over (order by s desc, page_id) as r from titles) t where page_id = ${target})::int as title,
             (select count(*) from titles)::int as title_n,
             (select min(r) from parts join mine using (vault_id, id))::int as part, (select count(*) from parts)::int as parts
      -- the filters of the rows, unused here: every parameter needs a type
      where $9::text[] is null or $10::boolean is not null`;

/** What the target holds, whatever the search found. */
export interface Facts {
  parts: number;
  vectors: number;
  foreign_vectors: number;
  strict: boolean;
  missing_words: string[];
  missing_names: string[];
  similarity: number | null;
  /** One of its names is like the question. */
  title_like: boolean;
}

/** Parameters: vault, target, words of the question, names, single words, vector of the question, embedding model, normalized title. */
export const FACTS_SQL = (dims: number) => {
  const q = (fn: string, x: string) => `(${["italian", "english", "simple"].map((c) => `${fn}('${c}', ${x})`).join(" || ")})`;
  return `
    with mine as materialized (select * from chunks where vault_id = $1 and (page_id = $2 or source_id = $2))
    select (select count(*) from mine)::int as parts,
           (select count(*) from mine where embedding is not null and embedding_model = $7)::int as vectors,
           (select count(*) from mine where embedding is not null and embedding_model is distinct from $7)::int as foreign_vectors,
           exists (select 1 from mine where tsv @@ ${q("websearch_to_tsquery", "$3")}) as strict,
           array(select w from unnest($5::text[]) w where not exists (select 1 from mine where tsv @@ ${q("plainto_tsquery", "w")})) as missing_words,
           array(select w from unnest($4::text[]) w where not exists (select 1 from mine where tsv @@ ${q("phraseto_tsquery", "w")})) as missing_names,
           (select max(case when embedding_model = $7 then 1 - (${vecExpr(dims)} <=> $6::halfvec(${dims})) end) from mine where embedding is not null)::float8 as similarity,
           exists (select 1 from aliases where page_id = $2 and alias_norm % $8) as title_like`;
};

interface Input {
  kind: "page" | "source";
  ranks: Ranks | null;
  facts: Facts;
  names: string[];
  looseWords: string[];
  candidates: number;
  hasVector: boolean;
  indexed: boolean;
  minSimilarity: number;
  few: number;
}

export function explainBranches(i: Input): Branch[] {
  const { ranks: r, facts: f } = i;
  const branch = (name: BranchName, position: number | null | undefined, of: number | undefined, why: () => [Reason, string[]?]): Branch => {
    if (position) return { name, position, of: of ?? 0, reason: null, detail: [] };
    const [reason, detail = []] = why();
    return { name, position: null, of: of ?? 0, reason, detail };
  };
  return [
    branch("words", r?.words, r?.words_n, () => (f.strict ? ["beyond_candidates"] : f.missing_words.length ? ["missing_words", f.missing_words] : ["words_apart"])),
    branch("some_words", r?.some, r?.some_n, () =>
      !i.looseWords.length ? ["one_word"] : r?.words ? ["already_found"] : (r?.words_n ?? 0) >= i.few ? ["not_needed"] : (r?.some_n ?? 0) >= i.candidates ? ["beyond_candidates"] : ["few_words", f.missing_words],
    ),
    branch("vector", r?.vector, r?.vector_n, () =>
      !i.indexed ? ["no_index"]
      : !i.hasVector ? ["model_down"]
      : !f.vectors ? [f.foreign_vectors ? "other_model" : "no_vectors"]
      : i.minSimilarity > 0 && f.similarity !== null && f.similarity < i.minSimilarity ? ["too_far", [f.similarity.toFixed(2), i.minSimilarity.toFixed(2)]]
      : ["beyond_candidates"],
    ),
    branch("names", r?.names, r?.names_n, () => (!i.names.length ? ["no_name"] : f.missing_names.length === i.names.length ? ["name_missing", i.names] : ["beyond_candidates"])),
    branch("titles", r?.title, r?.title_n, () => (i.kind === "source" ? ["not_a_page"] : f.title_like ? ["beyond_candidates"] : ["title_differs"])),
  ];
}

export function outcomeOf(o: {
  filter: "vault_filter" | "type_filter" | "source_filter" | null;
  returned: boolean;
  before: number | null;
  position: number | null;
  limit: number;
  anyBranch: boolean;
}): Outcome {
  if (o.filter) return o.filter;
  if (o.returned) return "returned";
  if (!o.anyBranch) return "no_branch";
  if (o.before === null) return "fusion_limit";
  return o.position! > o.limit ? "limit" : "budget";
}
