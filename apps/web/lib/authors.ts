/** People credited on published pages. Keep this factual: no invented titles or credentials. */
export type Author = {
  slug: string;
  name: string;
  role: string;
  url: string;
  github: string;
};

export const KUNAL_SIYAG: Author = {
  slug: "kunal-siyag",
  name: "Kunal Siyag",
  role: "Maintainer of ProtectedShare",
  url: "https://protectedshare.me/authors/kunal-siyag",
  github: "https://github.com/KunalSiyag",
};

export const AUTHORS: Author[] = [KUNAL_SIYAG];

/** JSON-LD node id for an author, so the Organization's founder and the blog's bylines name one Person. */
export function personId(author: Author): string {
  return `${author.url}#person`;
}

export function personJsonLd(author: Author) {
  return {
    "@type": "Person",
    "@id": personId(author),
    name: author.name,
    url: author.url,
    sameAs: [author.github],
  };
}
