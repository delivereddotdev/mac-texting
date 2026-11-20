import { createRoot } from "react-dom/client";
import { useResource, type State } from "./api.ts";
import { ContactsScreen, HomeScreen } from "./lists.tsx";
import { Link, useRoute, type Tab } from "./router.tsx";
import { ThreadScreen } from "./thread.tsx";

function TabBar({ current }: { current: Tab }) {
  return (
    <nav className="tabbar">
      <Link to="/" className={current === "home" ? "tab on" : "tab"}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3.5 10.5 12 3.5l8.5 7V20a1 1 0 0 1-1 1H15v-6.5H9V21H4.5a1 1 0 0 1-1-1z" />
        </svg>
        Home
      </Link>
      <Link to="/contacts" className={current === "contacts" ? "tab on" : "tab"}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="8" r="4" />
          <path d="M4 20.5c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5z" />
        </svg>
        Contacts
      </Link>
    </nav>
  );
}

function App() {
  const route = useRoute();
  const state = useResource<State>("/api/state");

  if (route.screen === "thread") {
    return <ThreadScreen key={route.id} id={route.id} from={route.from} state={state.data} />;
  }
  return (
    <>
      {route.screen === "home" ? <HomeScreen state={state} /> : <ContactsScreen />}
      <TabBar current={route.screen} />
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
