import { useEffect, useState, type MouseEvent, type ReactNode } from "react";

export type Tab = "home" | "contacts";
export type Route = { screen: Tab } | { screen: "thread"; id: number; from: Tab };

function readRoute(): Route {
  const thread = location.pathname.match(/^\/contacts\/(\d+)\/?$/);
  if (thread) {
    const from = (history.state as { from?: Tab } | null)?.from ?? "home";
    return { screen: "thread", id: Number(thread[1]), from };
  }
  if (location.pathname.startsWith("/contacts")) return { screen: "contacts" };
  return { screen: "home" };
}

export function useRoute(): Route {
  const [route, keepRoute] = useState<Route>(readRoute);
  useEffect(() => {
    const onPop = () => keepRoute(readRoute());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  return route;
}

export function go(path: string, from?: Tab) {
  history.pushState({ from }, "", path);
  window.scrollTo(0, 0);
  dispatchEvent(new PopStateEvent("popstate", { state: { from } }));
}

export function back(fallback: Tab) {
  if ((history.state as { from?: Tab } | null)?.from) history.back();
  else go(fallback === "home" ? "/" : "/contacts");
}

export function Link(props: { to: string; from?: Tab; className?: string; children: ReactNode }) {
  const open = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    go(props.to, props.from);
  };
  return (
    <a href={props.to} className={props.className} onClick={open}>
      {props.children}
    </a>
  );
}
