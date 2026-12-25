import V34Page from "@/components/v34/shell/v34-page";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import { ArticleLayout, type ArticleBlock, type ArticleSource } from "@/components/v34/ui/article-layout";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Figure } from "@/components/v34/ui/figure";
import { v34Route, type V34RouteKey } from "@/lib/v34/routes";
import { COVERS } from "./covers";

/* The frame shared by the articles that report our own measurements. Each article file holds only its words. */

export type EvidenceArticle = {
  readonly route: V34RouteKey;
  readonly dek: string;
  readonly coverCaption: string;
  readonly blocks: readonly ArticleBlock[];
  readonly sources: readonly ArticleSource[];
};

/** The article and its closing strip, without the V34 frame, so it can be rendered on its own. */
export function EvidenceArticleBody({ article, published, modified }: { article: EvidenceArticle; published: string; modified: string }) {
  const record = v34Route(article.route);
  const Cover = COVERS[article.route];
  if (!Cover) throw new Error(`journal: the article ${article.route} has no cover`);
  return (
    <>
      <ArticleLayout
        title={record.heading}
        dek={article.dek}
        published={published}
        modified={modified}
        breadcrumb={[{ href: v34Route("home").path, label: "Home" }, { href: v34Route("journal").path, label: v34Route("journal").ogLabel }]}
        cover={<Figure art={<Cover />} caption={article.coverCaption} />}
        blocks={article.blocks}
        sources={article.sources}
        surface="deep"
      />
      <FinalCta tone="deep"
        title="A score is worth what you can check about it."
        cta={{ href: v34Route("evidence").path, label: "Inspect the evidence" }}
        secondary={{ href: v34Route("journal").path, label: "All field guides →" }}
      />
    </>
  );
}

export function EvidenceArticlePage({ article, published, modified }: { article: EvidenceArticle; published: string; modified: string }) {
  return (
    <V34Page route={article.route}>
      <RouteJsonLd route={article.route} />
      <EvidenceArticleBody article={article} published={published} modified={modified} />
    </V34Page>
  );
}
