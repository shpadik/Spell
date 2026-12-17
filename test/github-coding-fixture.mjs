// Synthetic fine-grained PAT fixture; no real GitHub account or runner.
import { githubFixture, REPOSITORY, SHA, TREE_SHA } from "./github-fixture.mjs";
export const NEXT = "5".repeat(40), NEW_TREE = "6".repeat(40);
export const TOKEN = "github_pat_" + "synthetic_only_".repeat(4);
export function codingFixture() {
  const fixture = githubFixture();
  const fallback = fixture.fetcher;
  fixture.env.ROUTER_GITHUB_TOKEN = TOKEN;
  fixture.state.head = SHA;
  fixture.state.protected = false;
  fixture.state.mutations = [];
  fixture.fetcher = async (url, init) => {
    const parsed = new URL(url), path = parsed.pathname + parsed.search, method = init.method;
    const body = init.body ? JSON.parse(init.body) : null;
    if (parsed.origin !== "https://api.github.com") throw Error("Unexpected fixture origin");
    if (path === "/user" || path === "/user/repos?per_page=100&sort=full_name") {
      fixture.state.calls.push({path,method,authorization:init.headers.Authorization});
      return Response.json(path === "/user" ? {id:77,login:"fixture-owner"} : fixture.state.repos);
    }
    if (path.startsWith("/repos/fixture-org/router/commits/") && path.endsWith(NEXT))
      return Response.json({sha:NEXT,commit:{tree:{sha:TREE_SHA}}});
    if (path === "/repos/fixture-org/router/contents/src/worker.js?ref=" + NEXT)
      url = String(url).replace(NEXT, SHA);
    if (path === "/repos/fixture-org/router" && method === "GET") return Response.json(REPOSITORY);
    const suffix = path.slice("/repos/fixture-org/router".length);
    if (path.startsWith("/repos/fixture-org/router") && (
        (method !== "GET") || suffix.startsWith("/branches/") || suffix.startsWith("/git/ref/") ||
        suffix.startsWith("/git/commits/") || suffix.startsWith("/pulls") || suffix.startsWith("/issues") ||
        suffix.includes("?recursive=1"))) {
      fixture.state.calls.push({path,method,body,authorization:init.headers.Authorization});
      if (method !== "GET") fixture.state.mutations.push({path,method,body});
      if (method === "POST" && suffix === "/git/refs") return Response.json({object:{sha:body.sha}});
      if (suffix.startsWith("/branches/")) return Response.json({protected:fixture.state.protected});
      if (suffix.startsWith("/git/ref/heads/")) return Response.json({object:{sha:fixture.state.head}});
      if (suffix.startsWith("/git/commits/")) return Response.json({tree:{sha:TREE_SHA}});
      if (method === "POST" && suffix === "/git/trees") return Response.json({sha:NEW_TREE});
      if (method === "POST" && suffix === "/git/commits") return Response.json({sha:NEXT});
      if (method === "PATCH") { fixture.state.head = body.sha; return Response.json({object:{sha:body.sha}}); }
      if (method === "PUT" && suffix.endsWith("/merge")) return Response.json({merged:true,sha:NEXT});
      if (suffix.includes("?recursive=1")) return Response.json({truncated:false,tree:[
        {path:"src/worker.js",sha:"2".repeat(40),mode:"100644",type:"blob",size:fixture.state.content.length}]});
      if (suffix === "/pulls/7") return Response.json({number:7,title:"Fix fixture",state:"open",
        head:{sha:fixture.state.head,repo:{id:17}},html_url:"https://github.com/fixture-org/router/pull/7"});
      if (method === "GET") return Response.json([]);
      return Response.json({number:7,title:body.title || "Comment",body:body.body,state:"open",
        html_url:"https://github.com/fixture-org/router/pull/7"});
    }
    if (path.startsWith("/search/code?")) return Response.json({total_count:1,
      items:[{path:"src/worker.js",sha:SHA,repository:REPOSITORY}]});
    return fallback(url,init);
  };
  return fixture;
}
