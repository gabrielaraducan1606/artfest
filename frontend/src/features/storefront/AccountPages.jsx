// src/features/storefront/AccountPages.jsx
//
// Contul clientului pe domeniul magazinului independent (doar Business; backend: /api/storefront/account).
// Aspectul: aceleași componente vizuale ale magazinului (Store Builder: culori, fonturi, câmpuri, butoane).
// Adrese: /cont (autentificare / creare cont), /cont/verificare, /cont/resetare-parola (token în #t=),
// /cont/comenzi, /cont/comenzi/:id, /cont/adrese, /cont/profil. Comanda fără cont rămâne disponibilă.
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { storefrontStyles as styles } from "../storeBuilder/Storefront.jsx";
import { formatCents } from "./storefrontCart.js";
import a from "./StorefrontAccount.module.css";

const STATUS_LABELS = { PENDING: "În așteptare", PAID: "Plătită", FULFILLED: "Finalizată", CANCELLED: "Anulată" };
const AccountContext = createContext(null);
export const useAccount = () => useContext(AccountContext);

/** Starea contului pentru tot magazinul (antet + pagini). Fără API de cont (previzualizare) = dezactivat. */
export function AccountProvider({ api, children }) {
  const [state, setState] = useState({ loaded: false, enabled: false, customer: null, registrationOpen: false });
  const refresh = useCallback(() => {
    if (!api) return Promise.resolve(setState({ loaded: true, enabled: false, customer: null, registrationOpen: false }));
    return api
      .status()
      .then((res) => setState({ loaded: true, enabled: true, customer: res.customer || null, registrationOpen: res.registrationOpen === true }))
      .catch(() => setState({ loaded: true, enabled: false, customer: null, registrationOpen: false }));
  }, [api]);
  useEffect(() => {
    refresh();
  }, [refresh]);
  return <AccountContext.Provider value={{ ...state, api, refresh }}>{children}</AccountContext.Provider>;
}

/** Intrarea în cont din antet (desktop și mobil): pictogramă, ca a coșului. */
export function HeaderAccount({ href }) {
  const account = useAccount();
  if (!account?.enabled) return null;
  const label = account.customer ? `Contul meu (${account.customer.name})` : "Autentificare sau cont nou";
  return (
    <a href={href} className={styles.headerCart} aria-label={label} title={label} data-testid="sf-header-account">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
        <circle cx="12" cy="8.5" r="3.8" fill="none" stroke="currentColor" strokeWidth="1.8" />
        <path d="M4.5 20c1.2-3.6 4-5.4 7.5-5.4s6.3 1.8 7.5 5.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
      {account.customer ? <span className={a.signedInDot} aria-hidden="true" /> : null}
    </a>
  );
}

const readFragmentToken = () => {
  const m = /[#&]t=([a-f0-9]{64})/.exec(window.location.hash || "");
  if (m) window.history.replaceState(null, "", window.location.pathname + window.location.search); // nu rămâne în istoric
  return m ? m[1] : null;
};

function Field({ id, label, type = "text", value, onChange, autoComplete, required = true, hint }) {
  return (
    <label className={styles.field} htmlFor={id}>
      <span className={styles.fieldLabel}>
        {label}
        {required ? " *" : ""}
      </span>
      <input id={id} className={styles.input} type={type} value={value} autoComplete={autoComplete} required={required} onChange={(e) => onChange(e.target.value)} />
      {hint ? <span className={a.hint}>{hint}</span> : null}
    </label>
  );
}

function Message({ error, ok }) {
  if (error) return <p className={styles.problem} role="alert">{error}</p>;
  if (ok) return <p className={a.ok} role="status">{ok}</p>;
  return null;
}

const errText = (e, fallback = "A apărut o eroare. Încearcă din nou.") => e?.data?.message || fallback;

function AccountNav({ paths, current }) {
  const account = useAccount();
  const navigate = useNavigate();
  const links = [
    ["orders", "Comenzile mele", paths.accountOrders],
    ["addresses", "Adrese", paths.accountAddresses],
    ["profile", "Date personale și parolă", paths.accountProfile],
  ];
  const logout = async () => {
    await account.api.logout().catch(() => {});
    await account.refresh();
    navigate(paths.account);
  };
  return (
    <nav className={a.nav} aria-label="Contul meu">
      {links.map(([key, label, href]) => (
        <a key={key} href={href} className={key === current ? a.navActive : a.navLink} aria-current={key === current ? "page" : undefined}>
          {label}
        </a>
      ))}
      <button type="button" className={styles.linkButton} onClick={logout}>
        Deconectare
      </button>
    </nav>
  );
}

function SignedIn({ paths, current, title, children }) {
  const account = useAccount();
  const navigate = useNavigate();
  useEffect(() => {
    if (account.loaded && account.enabled && !account.customer) navigate(paths.account, { replace: true });
  }, [account.loaded, account.enabled, account.customer, navigate, paths.account]);
  if (!account.loaded) return null;
  if (!account.enabled) return <NotAvailable />;
  if (!account.customer) return null;
  return (
    <main className={styles.page}>
      <h1 className={styles.pageTitle}>{title}</h1>
      <div className={a.layout}>
        <AccountNav paths={paths} current={current} />
        <section className={a.panel}>{children}</section>
      </div>
    </main>
  );
}

function NotAvailable() {
  return (
    <main className={styles.page}>
      <h1 className={styles.pageTitle}>Contul de client</h1>
      <p>Conturile de client nu sunt disponibile pe acest site. Poți comanda fără cont.</p>
    </main>
  );
}

/* ---------------- /cont: autentificare + cont nou ---------------- */

export function AccountHome({ paths }) {
  const account = useAccount();
  const navigate = useNavigate();
  const [mode, setMode] = useState("login");
  const [form, setForm] = useState({ email: "", password: "", name: "", phone: "", acceptTerms: false });
  const [msg, setMsg] = useState({ error: null, ok: null, busy: false });
  const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }));

  useEffect(() => {
    if (account.customer) navigate(paths.accountOrders, { replace: true });
  }, [account.customer, navigate, paths.accountOrders]);
  if (!account.loaded) return null;
  if (!account.enabled) return <NotAvailable />;

  const submit = async (e) => {
    e.preventDefault();
    setMsg({ error: null, ok: null, busy: true });
    try {
      if (mode === "login") {
        await account.api.login({ email: form.email, password: form.password });
        await account.refresh();
        return;
      }
      if (mode === "forgot") {
        await account.api.forgotPassword(form.email);
        return setMsg({ error: null, busy: false, ok: "Dacă adresa are un cont, vei primi un email cu linkul de resetare a parolei." });
      }
      await account.api.register({ email: form.email, password: form.password, name: form.name, phone: form.phone, acceptTerms: form.acceptTerms });
      setMsg({ error: null, busy: false, ok: "Ți-am trimis un email de confirmare. Deschide linkul din email, apoi autentifică-te." });
      setMode("login");
    } catch (error) {
      setMsg({ error: errText(error), ok: null, busy: false });
    }
  };

  const titles = { login: "Autentificare", register: "Cont nou", forgot: "Ai uitat parola?" };
  return (
    <main className={styles.page}>
      <h1 className={styles.pageTitle}>{titles[mode]}</h1>
      <form className={a.form} onSubmit={submit} noValidate>
        {mode === "register" ? <Field id="sf-acc-name" label="Nume și prenume" value={form.name} onChange={set("name")} autoComplete="name" /> : null}
        <Field id="sf-acc-email" label="Email" type="email" value={form.email} onChange={set("email")} autoComplete="email" />
        {mode !== "forgot" ? (
          <Field id="sf-acc-password" label="Parolă" type="password" value={form.password} onChange={set("password")} autoComplete={mode === "register" ? "new-password" : "current-password"} hint={mode === "register" ? "Cel puțin 8 caractere." : null} />
        ) : null}
        {mode === "register" ? (
          <>
            <Field id="sf-acc-phone" label="Telefon" type="tel" value={form.phone} onChange={set("phone")} autoComplete="tel" required={false} />
            <label className={a.check}>
              <input type="checkbox" checked={form.acceptTerms} onChange={(e) => set("acceptTerms")(e.target.checked)} />
              <span>Accept termenii și politica de confidențialitate ale magazinului.</span>
            </label>
          </>
        ) : null}
        <Message {...msg} />
        <button type="submit" className={styles.cartButton} disabled={msg.busy}>
          {mode === "login" ? "Intră în cont" : mode === "register" ? "Creează contul" : "Trimite linkul"}
        </button>
        <div className={a.switches}>
          {mode !== "login" ? (
            <button type="button" className={styles.linkButton} onClick={() => setMode("login")}>
              Am deja cont
            </button>
          ) : null}
          {mode !== "register" && account.registrationOpen ? (
            <button type="button" className={styles.linkButton} onClick={() => setMode("register")}>
              Creează un cont
            </button>
          ) : null}
          {mode === "login" ? (
            <button type="button" className={styles.linkButton} onClick={() => setMode("forgot")}>
              Am uitat parola
            </button>
          ) : null}
        </div>
        <p className={a.hint}>Contul este doar pentru acest magazin. Poți comanda și fără cont.</p>
      </form>
    </main>
  );
}

/* ---------------- /cont/verificare și /cont/resetare-parola ---------------- */

export function AccountVerify({ paths }) {
  const account = useAccount();
  const [state, setState] = useState({ status: "working", error: null });
  useEffect(() => {
    if (!account?.api) return;
    const token = readFragmentToken();
    if (!token) return setState({ status: "error", error: "Linkul nu este complet. Deschide-l din nou din email." });
    account.api
      .verifyEmail(token)
      .then(() => setState({ status: "done", error: null }))
      .catch((e) => setState({ status: "error", error: errText(e, "Linkul nu mai este valabil.") }));
  }, [account?.api]);
  return (
    <main className={styles.page}>
      <h1 className={styles.pageTitle}>Confirmarea adresei de email</h1>
      {state.status === "working" ? <p>Se verifică…</p> : null}
      {state.status === "done" ? (
        <p className={a.ok}>
          Adresa a fost confirmată. <a href={paths.account}>Autentifică-te</a>.
        </p>
      ) : null}
      {state.error ? <p className={styles.problem}>{state.error}</p> : null}
    </main>
  );
}

export function AccountReset({ paths }) {
  const account = useAccount();
  const [token] = useState(readFragmentToken);
  const [password, setPassword] = useState("");
  const [msg, setMsg] = useState({ error: token ? null : "Linkul nu este complet. Deschide-l din nou din email.", ok: null, busy: false });
  const submit = async (e) => {
    e.preventDefault();
    setMsg({ error: null, ok: null, busy: true });
    try {
      await account.api.resetPassword(token, password);
      setMsg({ error: null, ok: "Parola a fost schimbată. Te poți autentifica.", busy: false });
    } catch (error) {
      setMsg({ error: errText(error), ok: null, busy: false });
    }
  };
  return (
    <main className={styles.page}>
      <h1 className={styles.pageTitle}>Parolă nouă</h1>
      <form className={a.form} onSubmit={submit} noValidate>
        <Field id="sf-acc-new" label="Parola nouă" type="password" value={password} onChange={setPassword} autoComplete="new-password" hint="Cel puțin 8 caractere." />
        <Message {...msg} />
        <button type="submit" className={styles.cartButton} disabled={!token || msg.busy}>
          Salvează parola
        </button>
        {msg.ok ? <a href={paths.account}>Autentificare</a> : null}
      </form>
    </main>
  );
}

/* ---------------- comenzi ---------------- */

export function AccountOrders({ paths }) {
  const account = useAccount();
  const [state, setState] = useState({ status: "loading", orders: [] });
  useEffect(() => {
    if (!account?.customer) return;
    account.api
      .orders()
      .then((res) => setState({ status: "ready", orders: res.orders || [] }))
      .catch(() => setState({ status: "error", orders: [] }));
  }, [account?.api, account?.customer]);
  return (
    <SignedIn paths={paths} current="orders" title="Comenzile mele">
      {state.status === "loading" ? <p>Se încarcă…</p> : null}
      {state.status === "error" ? <p className={styles.problem}>Comenzile nu au putut fi încărcate.</p> : null}
      {state.status === "ready" && !state.orders.length ? <p>Nu ai încă nicio comandă plasată din cont.</p> : null}
      {state.orders.length ? (
        <ul className={a.list}>
          {state.orders.map((o) => (
            <li key={o.id} className={a.row}>
              <a href={paths.accountOrder(o.id)} className={a.rowMain}>
                Comanda #{o.orderNumber || o.id}
              </a>
              <span>{new Date(o.createdAt).toLocaleDateString("ro-RO")}</span>
              <span>{STATUS_LABELS[o.status] || o.status}</span>
              <strong>{formatCents(o.totalCents)}</strong>
            </li>
          ))}
        </ul>
      ) : null}
    </SignedIn>
  );
}

export function AccountOrder({ paths }) {
  const { id } = useParams();
  const account = useAccount();
  const [state, setState] = useState({ status: "loading", order: null });
  const [invoiceError, setInvoiceError] = useState(null);
  useEffect(() => {
    if (!account?.customer) return;
    account.api
      .order(id)
      .then((res) => setState({ status: "ready", order: res.order }))
      .catch(() => setState({ status: "missing", order: null }));
  }, [account?.api, account?.customer, id]);
  const download = async (inv) => {
    setInvoiceError(null);
    try {
      const blob = await account.api.invoicePdf(id, inv.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `Factura-${(inv.label || "comanda").replace(/[^A-Za-z0-9_-]+/g, "-")}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      setInvoiceError("Factura nu a putut fi descărcată. Încearcă din nou.");
    }
  };
  const o = state.order;
  return (
    <SignedIn paths={paths} current="orders" title={o ? `Comanda #${o.orderNumber}` : "Comanda"}>
      {state.status === "loading" ? <p>Se încarcă…</p> : null}
      {state.status === "missing" ? <p>Comanda nu a fost găsită.</p> : null}
      {o ? (
        <>
          <dl className={styles.details}>
            <dt>Data</dt>
            <dd>{new Date(o.createdAt).toLocaleString("ro-RO")}</dd>
            <dt>Stare</dt>
            <dd>{STATUS_LABELS[o.status] || o.status}</dd>
            <dt>Livrare</dt>
            <dd>{[o.delivery?.street, o.delivery?.city].filter(Boolean).join(", ")}</dd>
            <dt>Total</dt>
            <dd>{formatCents(o.totalCents)}</dd>
          </dl>
          <ul className={a.list}>
            {(o.items || []).map((it, i) => (
              <li key={`${it.productId}-${i}`} className={a.row}>
                <span className={a.rowMain}>{it.title}</span>
                <span>× {it.qty}</span>
                <strong>{formatCents(it.unitPriceCents * it.qty)}</strong>
              </li>
            ))}
          </ul>
          <h2 className={a.h2}>Facturi și documente</h2>
          {o.invoices?.length ? (
            <ul className={a.list}>
              {o.invoices.map((inv) => (
                <li key={inv.id} className={a.row}>
                  <span className={a.rowMain}>Factura {inv.label}</span>
                  <button type="button" className={styles.linkButton} onClick={() => download(inv)}>
                    Descarcă PDF
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className={a.hint}>Factura apare aici după ce este emisă de magazin.</p>
          )}
          <Message error={invoiceError} />
          <a href={paths.accountOrders}>← Toate comenzile</a>
        </>
      ) : null}
    </SignedIn>
  );
}

/* ---------------- adrese ---------------- */

const EMPTY_ADDRESS = { firstName: "", lastName: "", phone: "", county: "", city: "", street: "", postalCode: "", isDefault: false };

export function AccountAddresses({ paths }) {
  const account = useAccount();
  const [list, setList] = useState([]);
  const [editing, setEditing] = useState(null); // null | { id?, ...fields }
  const [msg, setMsg] = useState({ error: null, ok: null, busy: false });
  const load = useCallback(() => account?.api?.addresses().then((res) => setList(res.addresses || [])).catch(() => setList([])), [account?.api]);
  useEffect(() => {
    if (account?.customer) load();
  }, [account?.customer, load]);
  const set = (k) => (v) => setEditing((f) => ({ ...f, [k]: v }));
  const save = async (e) => {
    e.preventDefault();
    setMsg({ error: null, ok: null, busy: true });
    try {
      const { id, ...body } = editing;
      await account.api.saveAddress(body, id || null);
      setEditing(null);
      setMsg({ error: null, ok: "Adresa a fost salvată.", busy: false });
      load();
    } catch (error) {
      setMsg({ error: errText(error), ok: null, busy: false });
    }
  };
  const remove = async (id) => {
    await account.api.deleteAddress(id).catch(() => {});
    load();
  };
  return (
    <SignedIn paths={paths} current="addresses" title="Adresele mele">
      {list.length ? (
        <ul className={a.list}>
          {list.map((ad) => (
            <li key={ad.id} className={a.row}>
              <span className={a.rowMain}>
                {ad.firstName} {ad.lastName}, {ad.street}, {ad.city}, {ad.county}
                {ad.isDefault ? <em className={a.badge}>implicită</em> : null}
              </span>
              <button type="button" className={styles.linkButton} onClick={() => setEditing({ ...EMPTY_ADDRESS, ...ad, postalCode: ad.postalCode || "" })}>
                Modifică
              </button>
              <button type="button" className={styles.linkButton} onClick={() => remove(ad.id)}>
                Șterge
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>Nu ai adrese salvate.</p>
      )}
      {editing ? (
        <form className={a.form} onSubmit={save} noValidate>
          <div className={a.grid2}>
            <Field id="sf-ad-fn" label="Prenume" value={editing.firstName} onChange={set("firstName")} autoComplete="given-name" />
            <Field id="sf-ad-ln" label="Nume" value={editing.lastName} onChange={set("lastName")} autoComplete="family-name" />
          </div>
          <Field id="sf-ad-ph" label="Telefon" type="tel" value={editing.phone} onChange={set("phone")} autoComplete="tel" />
          <div className={a.grid2}>
            <Field id="sf-ad-co" label="Județ" value={editing.county} onChange={set("county")} autoComplete="address-level1" />
            <Field id="sf-ad-ci" label="Localitate" value={editing.city} onChange={set("city")} autoComplete="address-level2" />
          </div>
          <Field id="sf-ad-st" label="Adresă (stradă, număr, bloc, apartament)" value={editing.street} onChange={set("street")} autoComplete="street-address" />
          <Field id="sf-ad-pc" label="Cod poștal" value={editing.postalCode} onChange={set("postalCode")} autoComplete="postal-code" required={false} />
          <label className={a.check}>
            <input type="checkbox" checked={editing.isDefault} onChange={(e) => set("isDefault")(e.target.checked)} />
            <span>Adresa implicită</span>
          </label>
          <Message {...msg} />
          <div className={a.switches}>
            <button type="submit" className={styles.cartButton} disabled={msg.busy}>
              Salvează adresa
            </button>
            <button type="button" className={styles.linkButton} onClick={() => setEditing(null)}>
              Renunță
            </button>
          </div>
        </form>
      ) : (
        <>
          <Message {...msg} />
          <button type="button" className={styles.linkButton} onClick={() => setEditing({ ...EMPTY_ADDRESS })}>
            + Adaugă o adresă
          </button>
        </>
      )}
    </SignedIn>
  );
}

/* ---------------- profil, parolă, date personale ---------------- */

export function AccountProfile({ paths }) {
  const account = useAccount();
  const navigate = useNavigate();
  const c = account?.customer;
  const [profile, setProfile] = useState({ name: c?.name || "", phone: c?.phone || "" });
  const [pw, setPw] = useState({ current: "", next: "" });
  const [del, setDel] = useState("");
  const [msg, setMsg] = useState({ error: null, ok: null, busy: false });
  useEffect(() => {
    if (c) setProfile({ name: c.name || "", phone: c.phone || "" });
  }, [c]);
  const run = async (fn, ok) => {
    setMsg({ error: null, ok: null, busy: true });
    try {
      await fn();
      setMsg({ error: null, ok, busy: false });
    } catch (error) {
      setMsg({ error: errText(error), ok: null, busy: false });
    }
  };
  const exportData = () =>
    run(async () => {
      const data = await account.api.exportData();
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "datele-mele.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }, "Datele au fost descărcate.");
  return (
    <SignedIn paths={paths} current="profile" title="Date personale">
      <Message {...msg} />
      <form
        className={a.form}
        onSubmit={(e) => {
          e.preventDefault();
          run(async () => {
            await account.api.updateProfile(profile);
            await account.refresh();
          }, "Datele au fost salvate.");
        }}
      >
        <p className={a.hint}>Email: {c?.email}</p>
        <Field id="sf-pr-name" label="Nume și prenume" value={profile.name} onChange={(v) => setProfile((p) => ({ ...p, name: v }))} autoComplete="name" />
        <Field id="sf-pr-phone" label="Telefon" type="tel" value={profile.phone} onChange={(v) => setProfile((p) => ({ ...p, phone: v }))} autoComplete="tel" required={false} />
        <button type="submit" className={styles.cartButton} disabled={msg.busy}>
          Salvează
        </button>
      </form>
      <h2 className={a.h2}>Schimbă parola</h2>
      <form
        className={a.form}
        onSubmit={(e) => {
          e.preventDefault();
          run(async () => {
            await account.api.changePassword(pw.current, pw.next);
            setPw({ current: "", next: "" });
          }, "Parola a fost schimbată. Celelalte dispozitive au fost deconectate.");
        }}
      >
        <Field id="sf-pw-cur" label="Parola actuală" type="password" value={pw.current} onChange={(v) => setPw((p) => ({ ...p, current: v }))} autoComplete="current-password" />
        <Field id="sf-pw-new" label="Parola nouă" type="password" value={pw.next} onChange={(v) => setPw((p) => ({ ...p, next: v }))} autoComplete="new-password" hint="Cel puțin 8 caractere." />
        <button type="submit" className={styles.cartButton} disabled={msg.busy}>
          Schimbă parola
        </button>
      </form>
      <h2 className={a.h2}>Datele tale</h2>
      <p className={a.hint}>Poți descărca datele contului. Pentru corectarea datelor din comenzile deja plasate, contactează magazinul.</p>
      <button type="button" className={styles.linkButton} onClick={exportData}>
        Descarcă datele mele
      </button>
      <form
        className={a.form}
        onSubmit={(e) => {
          e.preventDefault();
          if (!window.confirm("Contul va fi șters definitiv. Comenzile și facturile emise se păstrează conform obligațiilor legale ale magazinului. Continui?")) return;
          run(async () => {
            await account.api.deleteAccount(del);
            await account.refresh();
            navigate(paths.account);
          }, "Contul a fost șters.");
        }}
      >
        <Field id="sf-del-pw" label="Parola, pentru ștergerea contului" type="password" value={del} onChange={setDel} autoComplete="current-password" />
        <button type="submit" className={styles.linkButton} disabled={msg.busy || !del}>
          Șterge contul
        </button>
      </form>
    </SignedIn>
  );
}
