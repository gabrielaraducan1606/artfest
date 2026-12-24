// src/features/storeBuilder/MenuEditor.jsx
//
// Meniul magazinului + submeniuri (un nivel), cu destinații: paginile fixe, categoriile individuale,
// colecțiile, paginile proprii. Doar Pro / Business (`canCustomize` = access.canCustomizeMenu din backend);
// pe Basic, meniul salvat se vede, dar nu se modifică (backend: 403 menu_plan_required).

import { Link } from "react-router-dom";
import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import {
  MENU_LIMITS,
  addNavChild,
  addNavItem,
  moveNavItem,
  navItemFromStoreCategory,
  navTargetFromKey,
  navTargetKey,
  navTargetOptions,
  removeNavItem,
  updateNavItem,
} from "./storeBuilderLogic.js";
import { hiddenCategoryNavigationRefs, visibleCategoryIds } from "../../../../backend/src/lib/storeBuilder/navigation.js";
import styles from "./StoreBuilder.module.css";

const UPGRADE_URL = "/setari?tab=subscription";
const CATEGORIES_URL = "/vendor/categorii-magazin";

function TargetSelect({ id, value, options, onChange, disabled }) {
  const groups = [...new Set(options.map((o) => o.group))];
  const known = options.some((o) => o.key === value);
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
      {!known ? <option value={value}>(destinație indisponibilă)</option> : null}
      {groups.map((group) => (
        <optgroup key={group} label={group}>
          {options
            .filter((o) => o.group === group)
            .map((o) => (
              <option key={o.key} value={o.key}>{o.label}</option>
            ))}
        </optgroup>
      ))}
    </select>
  );
}

const HIDDEN_NOTE = "Categoria e ascunsă sau a fost ștearsă: elementul nu apare în magazin până la reafișarea ei.";

function Row({ item, index, childIndex = null, count, options, disabled, onChange, hidden = false }) {
  const id = `nav-${index}${childIndex == null ? "" : `-${childIndex}`}`;
  const label = item.label || "element";
  return (
    <div className={styles.navRow}>
      <label className={styles.field}>
        Text
        <input
          type="text"
          value={item.label}
          maxLength={MENU_LIMITS.label}
          disabled={disabled}
          onChange={(e) => onChange((nav) => updateNavItem(nav, index, { label: e.target.value }, childIndex))}
        />
      </label>
      <label className={styles.field} htmlFor={`${id}-target`}>
        Duce la
        <TargetSelect
          id={`${id}-target`}
          value={navTargetKey(item.target)}
          options={options}
          disabled={disabled}
          onChange={(key) => onChange((nav) => updateNavItem(nav, index, { target: navTargetFromKey(key) }, childIndex))}
        />
      </label>
      {hidden ? (
        <p className={styles.navWarning} role="note">
          {HIDDEN_NOTE}
        </p>
      ) : null}
      {disabled ? null : (
        <div className={styles.navActions}>
          <button type="button" className={styles.icon} disabled={(childIndex ?? index) === 0} onClick={() => onChange((nav) => moveNavItem(nav, index, -1, childIndex))} aria-label={`Mută mai sus: ${label}`}>
            <ArrowUp size={16} aria-hidden="true" />
          </button>
          <button type="button" className={styles.icon} disabled={(childIndex ?? index) === count - 1} onClick={() => onChange((nav) => moveNavItem(nav, index, 1, childIndex))} aria-label={`Mută mai jos: ${label}`}>
            <ArrowDown size={16} aria-hidden="true" />
          </button>
          <button type="button" className={styles.icon} onClick={() => onChange((nav) => removeNavItem(nav, index, childIndex))} aria-label={`Șterge din meniu: ${label}`}>
            <Trash2 size={16} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}

export default function MenuEditor({ config, onChange, canCustomize, storeCategories = [], collections = [], categoriesKnown = true, onManageCategories }) {
  const navigation = config.navigation;
  // elementele spre categorii ascunse / șterse (aceeași regulă ca publicul); doar după ce lista e încărcată
  const hiddenRefs = categoriesKnown ? hiddenCategoryNavigationRefs(navigation, visibleCategoryIds(storeCategories)) : [];
  const isHidden = (index, childIndex = null) => hiddenRefs.some((r) => r.index === index && r.childIndex === childIndex);
  const options = navTargetOptions({ config, storeCategories, collections });
  const disabled = !canCustomize;
  const update = (fn) => onChange(fn(navigation));
  const full = navigation.length >= MENU_LIMITS.items;

  return (
    <fieldset className={styles.group} data-testid="menu-editor">
      <legend>Meniu</legend>
      {disabled ? (
        <p className={styles.notice}>
          Meniul personalizat și submeniurile sunt disponibile în abonamentele Pro și Business. Pe Basic, magazinul
          folosește meniul standard; ce ai configurat rămâne salvat. <Link to={UPGRADE_URL}>Vezi abonamentele</Link>
        </p>
      ) : (
        <p className={styles.muted}>
          Cel mult {MENU_LIMITS.items} elemente, fiecare cu un submeniu de cel mult {MENU_LIMITS.children} elemente.
        </p>
      )}

      <ol className={styles.sections}>
        {navigation.map((item, i) => (
          <li key={i} className={styles.sectionRow}>
            <Row item={item} index={i} count={navigation.length} options={options} disabled={disabled} onChange={update} hidden={isHidden(i)} />
            {item.children?.length ? (
              <ol className={styles.navChildren} aria-label={`Submeniu: ${item.label}`}>
                {item.children.map((child, j) => (
                  <li key={j}>
                    <Row item={child} index={i} childIndex={j} count={item.children.length} options={options} disabled={disabled} onChange={update} hidden={isHidden(i, j)} />
                  </li>
                ))}
              </ol>
            ) : null}
            {disabled ? null : (
              <button
                type="button"
                className={styles.secondary}
                disabled={(item.children?.length || 0) >= MENU_LIMITS.children}
                onClick={() => update((nav) => addNavChild(nav, i))}
              >
                Adaugă în submeniu
              </button>
            )}
          </li>
        ))}
      </ol>

      {disabled ? null : (
        <div className={styles.navAdd}>
          <button type="button" className={styles.secondary} disabled={full} onClick={() => update((nav) => addNavItem(nav))}>
            Adaugă element în meniu
          </button>
          {storeCategories.length ? (
            <label className={styles.field}>
              Adaugă o categorie (cu subcategoriile ei)
              <select
                value=""
                disabled={full}
                onChange={(e) => {
                  const category = storeCategories.find((c) => c.id === e.target.value);
                  if (category) update((nav) => addNavItem(nav, navItemFromStoreCategory(category)));
                }}
              >
                <option value="">Alege categoria…</option>
                {storeCategories.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </label>
          ) : (
            <p className={styles.muted}>
              {onManageCategories ? (
                <button type="button" className={styles.linkButton} onClick={onManageCategories}>Creează categorii proprii</button>
              ) : (
                <Link to={CATEGORIES_URL}>Creează categorii proprii</Link>
              )}{" "}
              ca să le poți adăuga în meniu.
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}
