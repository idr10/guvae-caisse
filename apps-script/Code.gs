/**
 * Guvae — synchronisation Google Sheet ⇄ application (Firebase)
 *
 *  • Feuille « Commandes » → collection Firestore « orders » (nouvelles commandes, modifications, suppressions)
 *  • Application → feuille : quand le statut ou la tentative change dans l'app, la cellule est mise à jour ici
 *
 * Fonctionne avec le compte Google du propriétaire (pas de mot de passe stocké).
 * Installation : exécuter une fois installer() et accepter les autorisations.
 */

const PROJECT = 'guvae-caisse';
const SHEET = 'Commandes';
const BASE = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents';
// Colonnes trouvées par leur titre (ligne 1) : on peut les déplacer sans casser la synchro
const TITRES = { nom: 'Nom', tel: 'Téléphone', ville: 'Ville', adresse: 'Adresse', couleur: 'Couleur', prix: 'Prix (DH)',
  statut: 'Statut', date: 'Date de commande', tentative: 'Tentatives', confirmation: 'Date de confirmation', uid: 'ID app',
  modele: 'Modèle', qte: 'Quantité' };   // « Modèle » : facultative (nom du produit Shopify) ; « Quantité » : facultative (1 par défaut)
function colonnes_(sh) {
  let h = sh.getRange(1, 1, 1, sh.getLastColumn()).getDisplayValues()[0].map(x => String(x).trim());
  // Colonne cachée « ID app » : identifiant fixe de chaque commande (ne change pas si on corrige le téléphone ou la date)
  if (h.indexOf(TITRES.uid) < 0) {
    const n = sh.getLastColumn() + 1;
    if (n > sh.getMaxColumns()) sh.insertColumnAfter(sh.getMaxColumns());
    sh.getRange(1, n).setValue(TITRES.uid).setNote('Ne pas modifier : identifiant de la commande dans l’application Guvae.');
    sh.hideColumns(n);
    h = h.concat(TITRES.uid);
  }
  const c = {};
  Object.keys(TITRES).forEach(k => { const i = h.indexOf(TITRES[k]); c[k] = i + 1; });
  if (!c.prix) { const i = h.findIndex(x => /^prix/i.test(x)); c.prix = i + 1; }
  ['nom', 'tel', 'statut', 'date'].forEach(k => { if (!c[k]) throw new Error('Colonne « ' + TITRES[k] + ' » introuvable'); });
  return c;
}

/* ---------------- Installation ---------------- */
function installer() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('synchroniser').timeBased().everyMinutes(1).create();
  ScriptApp.newTrigger('synchroniser').forSpreadsheet(SpreadsheetApp.getActive()).onChange().create();
  ScriptApp.newTrigger('synchroniserSendit').timeBased().everyMinutes(5).create();   // colis SENDIT → stock
  ScriptApp.newTrigger('chargerVilles').timeBased().everyDays(1).atHour(4).create();  // liste des villes SENDIT
  ScriptApp.newTrigger('rappelEnvoi').timeBased().everyDays(1).atHour(9).create();     // commandes à envoyer aujourd'hui
  ScriptApp.newTrigger('rappelClients').timeBased().everyMinutes(30).create();         // « Rappeler » : toutes les 2 h
  PropertiesService.getScriptProperties().deleteProperty('hash');
  synchroniser();
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Guvae').addItem('Synchroniser maintenant', 'synchroniserTout').addToUi();
}

/** Force un envoi complet de la feuille vers l'application. */
function synchroniserTout() {
  FORCER_APP = true;
  PropertiesService.getScriptProperties().deleteProperty('hash');
  synchroniser();
}

/* ---------------- Appel direct depuis l'application ----------------
 * Quand on change un statut dans l'app, elle appelle cette adresse pour que la feuille
 * soit mise à jour tout de suite (sinon le déclencheur de chaque minute s'en charge).
 * On vérifie que l'appel vient bien d'un des 2 comptes autorisés.
 */
const API_KEY = 'AIzaSyDhLMbiFQ9OT58rVOhniWSu_robn2Gn2C0';   // clé web Firebase (publique)
const AUTORISES = ['oussama@guvae.app', 'othman@guvae.app'];
function doPost(e) {
  try {
    const corps = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    // Formulaire COD guvae.com : il écrit la ligne avec SpreadsheetApp, ce qui ne déclenche pas onChange.
    // Il appelle donc cette adresse juste après, avec la clé créée par creerCleFormulaire().
    if (corps.action === 'formulaire') {
      const cle = PropertiesService.getScriptProperties().getProperty('cleFormulaire');
      if (!cle || corps.cle !== cle) return json_({ ok: false });
      synchroniser();
      return json_({ ok: true });
    }
    if (!corps.token) return json_({ ok: false });
    const res = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, {
      method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken: corps.token }), muteHttpExceptions: true
    });
    const u = (JSON.parse(res.getContentText()).users || [])[0];
    if (!u || AUTORISES.indexOf(u.email) < 0) return json_({ ok: false });
    const action = corps.action || 'sync';
    if (action === 'op') {                       // opération ajoutée dans la caisse → prévenir l'autre
      const nom = String(u.email).split('@')[0].replace(/^./, c => c.toUpperCase());
      const entree = corps.type === 'in', m = Math.round((Number(corps.montant) || 0) * 100) / 100;
      if (cfg_().notifOps !== false) envoyerNotif_(nom + ' : ' + (entree ? 'entrée +' : 'sortie −') + m + ' DH', String(corps.motif || '').slice(0, 80), u.localId);
      return json_({ ok: true });
    }
    if (action === 'stock') { cacheVider_('colisB'); verifierStockBas_(); return json_({ ok: true }); }
    if (action === 'colis') return json_(creerColis_(corps, u));   // confirmation → colis SENDIT
    if (action === 'ajouter') return json_(ajouterCommande_(corps));  // commande Instagram / WhatsApp → feuille
    if (action === 'modifier') return json_(modifierCommande_(corps)); // modification → feuille (+ colis SENDIT)
    if (action === 'programmer') return json_(programmerEnvoi_(corps)); // date d'envoi programmée
    if (action === 'supprimer') return json_(supprimerCommande_(corps, u)); // app + feuille + colis SENDIT (copie dans la corbeille)
    if (action === 'restaurer') return json_(restaurerCommande_(corps));   // corbeille → feuille + app
    if (action === 'retirerColis') return json_(retirerColis_(corps, u));
    if (action === 'catalogue') return json_(catalogue_(true));            // Réglages → Produits → « Actualiser »  // Annulé / Pas de réponse / Livré → colis en attente retiré de SENDIT
    FORCER_APP = true;
    synchroniser();
    return json_({ ok: true });
  } catch (err) {
    return json_({ ok: false, erreur: String(err) });
  }
}
/** À lancer une fois : crée la clé du formulaire (Journal d'exécution) — la donner à l'équipe du formulaire. */
function creerCleFormulaire() {
  const p = PropertiesService.getScriptProperties();
  const cle = p.getProperty('cleFormulaire') || Utilities.getUuid();
  p.setProperty('cleFormulaire', cle);
  Logger.log('Clé du formulaire : ' + cle);
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/* ---------------- Synchronisation ---------------- */
let FORCER_APP = false;   // true quand l'app demande une mise à jour immédiate
function synchroniser() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    const sh = SpreadsheetApp.getActive().getSheetByName(SHEET);
    if (!sh) throw new Error('Feuille « ' + SHEET + ' » introuvable');
    const COL = colonnes_(sh);
    let rows = lireLignes_(sh, COL);

    // 1) Application → feuille
    // Les changements faits dans l'app arrivent tout de suite par doPost ; ici on ne vérifie que toutes les 5 min (économise le quota Google)
    const enAttente = (FORCER_APP || new Date().getMinutes() % 5 === 0) ? requete_('appEdit', true) : [];
    if (enAttente.length) {
      const parId = {};
      rows.forEach(r => parId[r.id] = r);
      enAttente.forEach(d => {
        const id = d.name.split('/').pop(), f = depuisChamps_(d.fields || {}), r = parId[id];
        if (r) {
          if (f.statut !== undefined) {
            sh.getRange(r.ligne, COL.statut).setValue(f.statut);
            // Même règle que le script « dates automatiques » : date de confirmation quand Confirmé / Livré
            if (COL.confirmation) {
              const cell = sh.getRange(r.ligne, COL.confirmation);
              if (f.statut === 'Confirmé' || f.statut === 'Livré') { if (cell.getValue() === '' || cell.getFormula() !== '') cell.setValue(new Date()); }
              else if (cell.getValue() !== '' || cell.getFormula() !== '') cell.clearContent();
            }
          }
          if (f.tentative !== undefined && COL.tentative) sh.getRange(r.ligne, COL.tentative).setValue(f.tentative === '' ? '' : Number(f.tentative));
        }
        // On retire le drapeau seulement si personne n'a re-modifié entre-temps
        try {
          commit_([{ update: { name: d.name, fields: { appEdit: { booleanValue: false } } }, updateMask: { fieldPaths: ['appEdit'] },
            currentDocument: { updateTime: d.updateTime } }]);
        } catch (e) { /* modifié à nouveau : sera traité au prochain passage */ }
      });
      SpreadsheetApp.flush();
      rows = lireLignes_(sh, COL);
    }

    // 2) Feuille → application (seulement si la feuille a changé)
    const props = PropertiesService.getScriptProperties();
    const empreinte = md5_(JSON.stringify(rows.map(r => [r.id, r.h])));
    if (props.getProperty('hash') === empreinte) return;

    const existants = listerTout_();           // { id: { h, appEdit } } (h en cache, appEdit toujours frais)
    const writes = [], nouvelles = [];
    const vus = {};
    rows.forEach(r => {
      vus[r.id] = true;
      const ex = existants[r.id];
      if (ex && ex.h === r.h) return;
      if (ex && ex.appEdit) return;            // une modification de l'app attend d'être appliquée
      const champs = {
        nom: r.nom, tel: r.tel, wa: r.wa, ville: r.ville, adresse: r.adresse, couleur: r.couleur,
        prix: r.prix, statut: r.statut, tentative: r.tentative, date: r.date, ts: r.ts, ligne: r.ligne, h: r.h, qte: r.qte
      };
      if (!ex) {
        champs.appEdit = false;
        // Nouvelle commande arrivée dans la feuille (site, Releasit…) → notification
        if (r.ts > Date.now() - 6 * 3600e3 && (!r.statut || r.statut === 'Nouveau')) nouvelles.push(r);
      }
      writes.push({ update: { name: docName_(r.id), fields: versChamps_(champs) }, updateMask: { fieldPaths: Object.keys(champs) } });
    });
    const disparues = Object.keys(existants).filter(id => !vus[id]);
    disparues.forEach(id => writes.push({ delete: docName_(id) }));
    for (let i = 0; i < writes.length; i += 400) commit_(writes.slice(i, i + 400));
    // Page de suivi des clientes (guvae.com)
    suivre_(writes.filter(w => w.update).map(w => w.update.name.split('/').pop()));
    oublierSuivis_(disparues);
    const h = {}; rows.forEach(r => { const ex = existants[r.id]; h[r.id] = ex && ex.appEdit ? ex.h : r.h; });
    cacheEcrire_('orders', h);
    props.setProperty('hash', empreinte);
    if (nouvelles.length && cfg_().notifEnvoi !== false) {   // même réglage que « Commandes » dans l'app
      try {
        const desc = r => (r.qte > 1 ? r.qte + ' × ' : '') + r.couleur + (r.prix ? ' · ' + r.prix + ' DH' : '');
        if (nouvelles.length === 1) envoyerNotif_('🛍️ Nouvelle commande', nouvelles[0].nom.slice(0, 40) + ' · ' + desc(nouvelles[0]));
        else envoyerNotif_('🛍️ ' + nouvelles.length + ' nouvelles commandes', nouvelles.slice(0, 3).map(r => r.nom.split(' ')[0] + ' (' + desc(r) + ')').join(' · ').slice(0, 150));
      } catch (e) { Logger.log('Notif commande : ' + e); }
    }
    // Nouvelle commande ou statut changé → stock réservé / rendu, et Shopify suit
    try { verifierStockBas_(null, rows); } catch (e) { Logger.log('Stock : ' + e); }
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- Lecture de la feuille ---------------- */
function lireLignes_(sh, COL) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  const w = sh.getLastColumn();
  const vals = sh.getRange(2, 1, n, w).getValues();
  const disp = sh.getRange(2, 1, n, w).getDisplayValues();
  const cell = (row, k) => COL[k] ? row[COL[k] - 1] : '';
  const out = [], dejaVu = {};
  // IDs déjà écrits dans la colonne « ID app » (une ligne copiée-collée garde l'ID de l'original : elle en reçoit un nouveau)
  const pris = {};
  if (COL.uid) disp.forEach(d => { const u = String(d[COL.uid - 1]).trim(); if (u) pris[u] = (pris[u] || 0) + 1; });
  const ecrire = [];
  for (let i = 0; i < n; i++) {
    const v = vals[i], d = disp[i];
    const nom = String(cell(d, 'nom')).trim(), tel = String(cell(d, 'tel')).trim();
    if (!nom && !tel) continue;
    const chiffres = tel.replace(/\D/g, '');
    const neuf = chiffres.slice(-9);
    const date = String(cell(d, 'date')).trim();
    let id = COL.uid ? String(cell(d, 'uid')).trim() : '';
    if (id && dejaVu[id]) id = '';                       // doublon (ligne copiée) → nouvel ID
    if (!id) {
      // 1re fois : même ID qu'avant (date + téléphone) pour garder le lien avec l'app, sinon un ID libre
      const base = md5_(date + '|' + neuf).slice(0, 20);
      id = base; let k = 1;
      while (dejaVu[id] || pris[id]) id = base + '-' + (++k);
      if (COL.uid) ecrire.push([i + 2, id]);
    }
    dejaVu[id] = 1;
    const prixBrut = cell(v, 'prix');
    const r = {
      ligne: i + 2, id,
      nom, tel, wa: neuf ? '212' + neuf : '',
      ville: String(cell(d, 'ville')).trim().replace(/^-$/, ''),
      adresse: String(cell(d, 'adresse')).trim(),
      couleur: article_(modeleDe_(cell(d, 'modele')) || modeleCommande_(couleurFeuille_(cell(d, 'couleur')), cell(v, 'prix')), couleurFeuille_(cell(d, 'couleur'))),
      prix: typeof prixBrut === 'number' ? prixBrut : (parseFloat(String(prixBrut).replace(',', '.').replace(/[^\d.]/g, '')) || 0),
      statut: String(cell(d, 'statut')).trim(),
      tentative: String(cell(d, 'tentative')).trim(),
      date, ts: lireDate_(cell(v, 'date'), date),
      qte: Math.min(20, Math.max(1, parseInt(String(cell(d, 'qte')).replace(/\D/g, ''), 10) || 1))   // plusieurs sacs sur une ligne
    };
    // (la quantité n'entre dans l'empreinte que si > 1 : les anciennes commandes ne sont pas réécrites)
    r.h = md5_(JSON.stringify([r.nom, r.tel, r.ville, r.adresse, r.couleur, r.prix, r.statut, r.tentative, r.date, r.ligne].concat(r.qte > 1 ? [r.qte] : [])));
    out.push(r);
  }
  if (ecrire.length) {                                   // une seule écriture pour toute la colonne
    const col = disp.map(d => [String(d[COL.uid - 1]).trim()]);
    ecrire.forEach(([ligne, id]) => col[ligne - 2] = [id]);
    sh.getRange(2, COL.uid, n, 1).setNumberFormat('@').setValues(col);
  }
  return out;
}

function lireDate_(brut, texte) {
  if (brut instanceof Date) return brut.getTime();
  let m = texte.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
  m = texte.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
  return 0;
}

/* ---------------- Firestore (REST) ---------------- */
function appel_(methode, url, corps) {
  const res = UrlFetchApp.fetch(url, {
    method: methode,
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Goog-User-Project': PROJECT },
    payload: corps ? JSON.stringify(corps) : undefined,
    muteHttpExceptions: true
  });
  const code = res.getResponseCode(), txt = res.getContentText();
  if (code >= 300) throw new Error('Firestore ' + code + ' : ' + txt.slice(0, 500));
  return txt ? JSON.parse(txt) : {};
}
/** Réglages de l'application (Compte → Réglages, document config/app). Lu une fois par exécution. */
let CFG_ = null;
function cfg_() {
  if (CFG_) return CFG_;
  const def = { stockBas: 5, shopifySync: true, notifOps: true, notifStock: true, notifColis: true, notifEnvoi: true, notifRappel: true };
  let x = {};
  try { x = depuisChamps_((appel_('get', BASE + '/config/app') || {}).fields || {}); } catch (e) { /* pas encore de réglages : valeurs par défaut */ }
  CFG_ = Object.assign({}, def, x);
  return CFG_;
}
/* ---------------- Modèles de sacs ----------------
 * Le 1er modèle des Réglages est le modèle principal : ses sacs s'appellent juste par la couleur (« Beige »).
 * Les autres : « Modèle · Couleur » (« Tote · Beige »). Ainsi le stock, les colis et Shopify restent compatibles. */
const SEP_MODELE = ' · ';
function modeles_() { try { const l = JSON.parse(cfg_().modeles || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; } }
const sansAccent_ = t => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
/** Nom du modèle reconnu dans un texte (colonne « Modèle », titre du produit Shopify) ; '' = modèle principal. */
function modeleDe_(texte) { return modeleDeListe_(texte, modeles_()); }   // le mot le plus long gagne (« Tote mini » avant « Tote »)
/** Modèle d'un produit Shopify : par son identifiant (modèles ajoutés automatiquement), sinon par son titre. */
function modeleProduit_(prod) {
  const id = String(prod.id || '').split('/').pop(), l = modeles_();
  const m = l.find((x, i) => i > 0 && x.pid && String(x.pid) === id);
  return m ? m.nom : modeleDe_(prod.title);
}
/** Produit Shopify sans couleur : le formulaire écrit « Default Title » → « Unique » (comme dans le catalogue). */
const couleurFeuille_ = c => /^\s*(default title|titre par d[ée]faut)\s*$/i.test(String(c || '')) ? 'Unique' : String(c || '').trim();
/** « Tote » + « Beige » → « Tote · Beige » ; modèle principal → « Beige ». */
function article_(modele, couleur) {
  const c = String(couleur || '').trim();
  if (!modele || !c || c.indexOf(SEP_MODELE) >= 0) return c;
  return (modele + SEP_MODELE + c).slice(0, 40);
}
const docName_ = id => 'projects/' + PROJECT + '/databases/(default)/documents/orders/' + id;
function commit_(writes) { if (writes.length) appel_('post', BASE + ':commit', { writes }); }

function requete_(champ, valeur) {
  const res = appel_('post', BASE + ':runQuery', { structuredQuery: {
    from: [{ collectionId: 'orders' }],
    where: { fieldFilter: { field: { fieldPath: champ }, op: 'EQUAL', value: { booleanValue: valeur } } }
  } });
  return res.filter(x => x.document).map(x => x.document);
}

function listerTout_() {
  const enCache = cacheLire_('orders');
  if (enCache) {                              // h : en cache ; appEdit : petite requête (seulement les commandes concernées)
    const out = {};
    Object.keys(enCache).forEach(id => out[id] = { h: enCache[id], appEdit: false });
    requete_('appEdit', true).forEach(d => { const id = d.name.split('/').pop(); if (out[id]) out[id].appEdit = true; });
    return out;
  }
  const out = {};
  let page = '';
  do {
    const res = appel_('get', BASE + '/orders?pageSize=300&mask.fieldPaths=h&mask.fieldPaths=appEdit' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    (res.documents || []).forEach(d => {
      const f = depuisChamps_(d.fields || {});
      out[d.name.split('/').pop()] = { h: f.h, appEdit: !!f.appEdit };
    });
    page = res.nextPageToken || '';
  } while (page);
  return out;
}

function versChamps_(o) {
  const f = {};
  Object.keys(o).forEach(k => {
    const v = o[k];
    if (typeof v === 'boolean') f[k] = { booleanValue: v };
    else if (typeof v === 'number') f[k] = Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    else f[k] = { stringValue: String(v == null ? '' : v) };
  });
  return f;
}
function depuisChamps_(f) {
  const o = {};
  Object.keys(f).forEach(k => {
    const v = f[k];
    o[k] = 'stringValue' in v ? v.stringValue : 'integerValue' in v ? Number(v.integerValue) : 'doubleValue' in v ? v.doubleValue : 'booleanValue' in v ? v.booleanValue : null;
  });
  return o;
}
/* ---------------- Cache (économise le quota Firestore : 50 000 lectures / jour) ----------------
 * Les scripts tournent toutes les 1 à 5 minutes : au lieu de relire toutes les commandes / tous les colis
 * à chaque fois, on garde ce qu'on a écrit dans le cache Google (6 h max, puis relecture complète). */
const CACHE_TTL = 6 * 3600;
function cacheEcrire_(nom, obj) {
  try {
    const c = CacheService.getScriptCache(), s = JSON.stringify(obj), parts = {}, n = Math.ceil(s.length / 30000);
    for (let i = 0; i < n; i++) parts[nom + '_' + i] = s.slice(i * 30000, (i + 1) * 30000);
    parts[nom + '_n'] = String(n);
    c.putAll(parts, CACHE_TTL);
  } catch (e) { cacheVider_(nom); }
}
function cacheLire_(nom) {
  try {
    const c = CacheService.getScriptCache(), n = Number(c.get(nom + '_n'));
    if (!n) return null;
    const keys = []; for (let i = 0; i < n; i++) keys.push(nom + '_' + i);
    const got = c.getAll(keys);
    if (keys.some(k => got[k] == null)) return null;
    return JSON.parse(keys.map(k => got[k]).join(''));
  } catch (e) { return null; }
}
function cacheVider_(nom) { try { CacheService.getScriptCache().remove(nom + '_n'); } catch (e) {} }

function md5_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8)
    .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}
