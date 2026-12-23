/**
 * Guvae — notifications sur le téléphone (Firebase Cloud Messaging)
 *
 *  • Opération ajoutée par l'autre utilisateur → « Othman : sortie −300 DH »
 *  • Stock bas (5 sacs ou moins) → « Stock bas — Noir : 4 disponibles »
 *
 * Les téléphones s'abonnent depuis l'app (Compte → Notifications) : leur jeton est
 * enregistré dans la collection « tokens ».
 */

const APP_URL = 'https://idr10.github.io/guvae-caisse/';
// Seuil du stock bas : Compte → Réglages dans l'app (5 par défaut)

/** Envoie une notification à tous les téléphones abonnés, sauf ceux de l'utilisateur `saufUid`. */
function envoyerNotif_(titre, corps, saufUid) {
  const res = appel_('get', BASE + '/tokens?pageSize=100');
  let envoyes = 0;
  (res.documents || []).forEach(d => {
    const f = depuisChamps_(d.fields || {});
    if (!f.token || (saufUid && f.uid === saufUid)) return;
    const r = UrlFetchApp.fetch('https://fcm.googleapis.com/v1/projects/' + PROJECT + '/messages:send', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Goog-User-Project': PROJECT },
      payload: JSON.stringify({ message: {
        token: f.token,
        webpush: {
          notification: { title: titre, body: corps, icon: APP_URL + 'icon-192.png', badge: APP_URL + 'favicon.png' },
          fcm_options: { link: APP_URL }
        }
      } })
    });
    const code = r.getResponseCode();
    if (code === 200) envoyes++;
    // Jeton expiré ou désinstallé : on le supprime
    else {
      Logger.log('FCM ' + code + ' (' + (f.user || '?') + ') : ' + r.getContentText().slice(0, 500));
      if (code === 404 || /UNREGISTERED/.test(r.getContentText())) {
        try { appel_('delete', 'https://firestore.googleapis.com/v1/' + d.name); } catch (e) {}
      }
    }
  });
  return envoyes;
}

/** Calcule le disponible par couleur (même calcul que l'app) et prévient quand il passe sous le seuil. */
/**
 * Règle du stock (la même dans l'application et dans le script) :
 *  - commande reçue (Nouveau, Rappeler, Confirmé)  → sac réservé (−1)
 *  - Livré                                          → reste sorti (vendu)
 *  - Annulé ou Pas de réponse                       → le sac revient (+1)
 *  - dès qu'un colis SENDIT existe pour la cliente (même téléphone), c'est le colis qui compte :
 *    en cours = en livraison, livré = vendu, annulé / refusé = en retour (pas disponible)
 *    jusqu'à « Retourné au vendeur » chez SENDIT (ou « Reçu » dans l'app) → le sac revient
 *  - commandes de plus de 60 jours jamais envoyées : oubliées (ne réservent plus)
 */
function calculStock_(moves, colis, orders, now) {
  const cle = c => String(c || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const stK = s => String(s || '').toUpperCase().replace(/_/g, '');
  const EN_COURS = ['PENDING', 'TOPREPARE', 'NEWDESTINATION', 'TOPICKUP', 'PICKEDUP', 'WAREHOUSE', 'TRANSIT', 'DISTRIBUTED', 'UNREACHABLE', 'POSTPONED', 'DELIVERING'];
  const by = {};
  let debut = Infinity;
  moves.forEach(m => {
    const k = cle(m.couleur); if (!k) return;
    by[k] = by[k] || { nom: String(m.couleur).trim(), possede: 0, enCours: 0, reserve: 0, vendu: 0, retours: 0, enRetour: 0 };
    by[k].possede += Number(m.qty) || 0;
    if (m.type === 'initial' && m.ts) debut = Math.min(debut, Number(m.ts));
  });
  if (debut === Infinity) debut = 0;
  const parTel = {};
  colis.forEach(c => {
    if (c.tel9) (parTel[c.tel9] = parTel[c.tel9] || []).push(c);
    const s = c.couleur && by[cle(c.couleur)]; if (!s) return;
    const st = stK(c.statut);
    if (st === 'DELIVERED') { if (!c.avant) { s.vendu++; s.possede--; } }
    else if (EN_COURS.indexOf(st) >= 0) s.enCours++;
    else if (st === 'CANCELED' || st === 'REJECTED') {
      // Retour : le sac n'est disponible qu'une fois revenu chez nous (SENDIT « Retourné au vendeur » ou « Reçu » dans l'app)
      if (stK(c.retour) === 'RETURNSELLER' || c.recu) s.retours++; else s.enRetour++;
    }
  });
  const FEN = now - 60 * 864e5;
  orders.forEach(o => {
    const s = o.couleur && by[cle(o.couleur)]; if (!s) return;
    const st = cle(o.statut);
    const t9 = String(o.tel || '').replace(/\D/g, '').slice(-9), ts = Number(o.ts) || 0;
    const q = Math.max(1, Number(o.qte) || 1);                                  // plusieurs sacs sur une commande
    const k = !o.main && t9 && (parTel[t9] || []).find(c => (Number(c.ts) || 0) >= ts - 864e5);
    if (!k && (st === 'annule' || st === 'pas de reponse')) return;             // le sac revient
    if (k) {                                                                    // le colis SENDIT compte déjà (1 sac)…
      if (q > 1 && cle(k.couleur) === cle(o.couleur)) {                         // …les autres sacs suivent le même colis
        const ks = stK(k.statut), n = q - 1;
        if (ks === 'DELIVERED') { if (!k.avant) { s.vendu += n; s.possede -= n; } }
        else if (EN_COURS.indexOf(ks) >= 0) s.enCours += n;
        else if (ks === 'CANCELED' || ks === 'REJECTED') { if (stK(k.retour) === 'RETURNSELLER' || k.recu) s.retours += n; else s.enRetour += n; }
      }
      return;
    }
    if (st === 'livre') { if (o.main || (ts >= FEN && ts >= debut)) { s.vendu += q; s.possede -= q; } return; }
    if (!o.main && ts < FEN) return;
    if (o.main && st === 'confirme') s.enCours += q; else s.reserve += q;
  });
  Object.keys(by).forEach(k => by[k].dispo = by[k].possede - by[k].enCours - by[k].reserve - by[k].enRetour);
  return by;
}

function verifierStockBas_(colisConnus, lignes) {   // colisConnus / lignes : déjà en mémoire (évite de tout relire)
  const lister = (col, champs) => {
    const out = []; let page = '';
    do {
      const r = appel_('get', BASE + '/' + col + '?pageSize=300' + champs.map(c => '&mask.fieldPaths=' + c).join('') + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
      (r.documents || []).forEach(d => out.push(depuisChamps_(d.fields || {})));
      page = r.nextPageToken || '';
    } while (page);
    return out;
  };
  const valeurs = o => Object.keys(o).map(k => o[k]);
  let colis = colisConnus || valeurs(listerColis_());
  if (colis.some(c => !('tel9' in c))) { cacheVider_('colisB'); colis = valeurs(listerColis_()); }  // ancien cache sans téléphone
  if (!lignes) { const sh = SpreadsheetApp.getActive().getSheetByName(SHEET); lignes = lireLignes_(sh, colonnes_(sh)); }
  // commandes livrées à la main (champ de l'app, pas dans la feuille)
  const main = {};
  appel_('post', BASE + ':runQuery', { structuredQuery: {
    from: [{ collectionId: 'orders' }],
    where: { fieldFilter: { field: { fieldPath: 'livraison' }, op: 'EQUAL', value: { stringValue: 'main' } } }
  } }).filter(x => x.document).forEach(x => main[x.document.name.split('/').pop()] = true);
  const stock = calculStock_(lister('stockMoves', ['couleur', 'qty', 'ts', 'type']), colis,
    lignes.map(r => ({ tel: r.tel, couleur: r.couleur, statut: r.statut, ts: r.ts, main: !!main[r.id], qte: r.qte })), Date.now());
  const props = PropertiesService.getScriptProperties();
  Object.keys(stock).forEach(k => {
    const s = stock[k], prop = 'stockbas_' + k, dernier = props.getProperty(prop);
    if (s.dispo <= Number(cfg_().stockBas)) {
      // On prévient une fois à chaque nouveau palier (5, 4, 3…), pas à chaque passage du script
      if (dernier === null || s.dispo < Number(dernier)) {
        if (cfg_().notifStock !== false) envoyerNotif_(s.dispo <= 0 ? '⚠️ Rupture de stock' : '⚠️ Stock bas',
          s.nom + ' : ' + (s.dispo <= 0 ? 'plus aucun sac disponible' : s.dispo + (s.dispo === 1 ? ' sac disponible' : ' sacs disponibles')));
        props.setProperty(prop, String(s.dispo));
      }
    } else if (dernier !== null) {
      props.deleteProperty(prop);                       // réapprovisionné : on pourra re-prévenir plus tard
    }
  });
  // Le même disponible est envoyé à Shopify (si la connexion Shopify est configurée)
  try { syncShopify_(stock); } catch (e) { Logger.log('Shopify : ' + e); }
}

/* ---------------- Commandes programmées ---------------- */
/** Enregistre (ou efface) le jour où il faut envoyer la commande chez SENDIT. */
function programmerEnvoi_(corps) {
  const id = String(corps.id || ''), jour = String(corps.livrerLe || '');
  if (!/^[\w-]{6,40}$/.test(id)) return { ok: false, erreur: 'Commande inconnue' };
  if (jour && !/^\d{4}-\d{2}-\d{2}$/.test(jour)) return { ok: false, erreur: 'Date invalide' };
  commit_([{ update: { name: docName_(id), fields: versChamps_({ livrerLe: jour }) }, updateMask: { fieldPaths: ['livrerLe'] } }]);
  return { ok: true };
}
/** Jour d'envoi = la veille de la livraison (samedi si la livraison est un lundi). */
function jourEnvoi_(iso) {
  const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() - 1); if (d.getDay() === 0) d.setDate(d.getDate() - 1);
  return Utilities.formatDate(d, 'Africa/Casablanca', 'yyyy-MM-dd');
}
/** Chaque matin (9h) : commandes à envoyer aujourd'hui (livraison demain), et celles oubliées. */
function rappelEnvoi() {
  const tz = 'Africa/Casablanca', auj = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const debut = Utilities.formatDate(new Date(Date.now() - 14 * 864e5), tz, 'yyyy-MM-dd');
  const fin = Utilities.formatDate(new Date(Date.now() + 3 * 864e5), tz, 'yyyy-MM-dd');
  const res = appel_('post', BASE + ':runQuery', { structuredQuery: {
    from: [{ collectionId: 'orders' }],
    where: { compositeFilter: { op: 'AND', filters: [
      { fieldFilter: { field: { fieldPath: 'livrerLe' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: debut } } },
      { fieldFilter: { field: { fieldPath: 'livrerLe' }, op: 'LESS_THAN_OR_EQUAL', value: { stringValue: fin } } }
    ] } }
  } });
  const l = res.filter(x => x.document).map(x => depuisChamps_(x.document.fields || {}))
    .filter(o => !o.senditCode && o.livraison !== 'main' && o.statut !== 'Livré' && o.statut !== 'Annulé' && jourEnvoi_(o.livrerLe) <= auj);
  if (!l.length || cfg_().notifEnvoi === false) return;
  const today = l.filter(o => jourEnvoi_(o.livrerLe) === auj), retard = l.length - today.length;
  const titre = today.length
    ? '📦 ' + today.length + (today.length > 1 ? ' commandes à envoyer' : ' commande à envoyer') + ' aujourd’hui'
    : '⚠️ ' + retard + (retard > 1 ? ' commandes en retard' : ' commande en retard');
  const noms = (today.length ? today : l).slice(0, 4).map(o => o.nom || '?').join(', ') + (l.length > 4 ? '…' : '');
  envoyerNotif_(titre, noms + (today.length && retard ? ' · ⚠️ ' + retard + ' en retard' : ''));
}
/**
 * Commandes « Rappeler » : une notification toutes les 2 h (de 9h à 22h) pour rappeler la cliente.
 * Le compteur démarre au premier passage ; un ancien compteur (plus de 14 h) redémarre sans notifier.
 */
function rappelClients() {
  const h = Number(Utilities.formatDate(new Date(), 'Africa/Casablanca', 'H'));
  if (h < 9 || h >= 22) return;
  const res = appel_('post', BASE + ':runQuery', { structuredQuery: {
    from: [{ collectionId: 'orders' }],
    where: { fieldFilter: { field: { fieldPath: 'statut' }, op: 'EQUAL', value: { stringValue: 'Rappeler' } } }
  } });
  const now = Date.now(), DEUX_H = 2 * 3600e3 - 5 * 60e3, VIEUX = 14 * 3600e3;
  const dus = [], writes = [];
  res.filter(x => x.document).forEach(x => {
    const f = depuisChamps_(x.document.fields || {}), age = now - (Number(f.rappelNotifAt) || 0);
    const maj = () => writes.push({ update: { name: x.document.name, fields: versChamps_({ rappelNotifAt: now }) }, updateMask: { fieldPaths: ['rappelNotifAt'] } });
    if (!f.rappelNotifAt || age > VIEUX) { maj(); return; }
    if (age >= DEUX_H) { dus.push(f.nom || 'Client'); maj(); }
  });
  commit_(writes);
  if (!dus.length || cfg_().notifRappel === false) return;
  envoyerNotif_(dus.length === 1 ? '📞 À rappeler : ' + dus[0] : '📞 ' + dus.length + ' clients à rappeler',
    dus.length === 1 ? 'Cela fait 2 h : rappelez la cliente.' : dus.slice(0, 5).join(', ') + (dus.length > 5 ? '…' : ''));
}
/** À lancer une fois : ajoute le rappel « Rappeler » toutes les 30 min (notifie toutes les 2 h). */
function installerRappelClients() {
  if (ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'rappelClients')) { Logger.log('Déjà installé'); return; }
  ScriptApp.newTrigger('rappelClients').timeBased().everyMinutes(30).create();
  Logger.log('Rappel « Rappeler » installé');
}

/** À lancer une fois : ajoute le rappel de 9h sans toucher aux autres déclencheurs. */
function installerRappel() {
  if (ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'rappelEnvoi')) { Logger.log('Rappel déjà installé'); return; }
  ScriptApp.newTrigger('rappelEnvoi').timeBased().everyDays(1).atHour(9).inTimezone('Africa/Casablanca').create();
  Logger.log('Rappel de 9h installé');
}

/** Test manuel : envoie une notification à tous les téléphones abonnés. */
function testNotification() {
  const t = appel_('get', BASE + '/tokens?pageSize=100');
  Logger.log('Téléphones abonnés : ' + (t.documents || []).length);
  Logger.log('Envoyées : ' + envoyerNotif_('Guvae', 'Les notifications fonctionnent ✅'));
}

/**
 * Guvae — stock Shopify = stock de l'application (sens unique : app → Shopify).
 *
 * Après chaque changement de stock, la quantité « disponible » de chaque couleur est écrite dans Shopify,
 * pour ne jamais vendre une couleur en rupture.
 *
 * Configuration (Paramètres du projet → Propriétés du script) :
 *   SHOPIFY_STORE          ex. guvae.myshopify.com
 *   et SOIT SHOPIFY_TOKEN  (jeton Admin API « shpat_… » d'une app personnalisée)
 *   SOIT SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (app créée dans le Dev Dashboard et installée sur la boutique)
 *   SHOPIFY_PRODUITS       (facultatif) filtre des produits, ex. « title:Sac* » ; sinon tous les produits
 * Droits nécessaires : read_products, read_inventory, write_inventory, read_locations
 */
const SHOPIFY_API = '2026-07';

function shopifyJeton_() {
  const p = PropertiesService.getScriptProperties();
  if (p.getProperty('SHOPIFY_TOKEN')) return p.getProperty('SHOPIFY_TOKEN');
  const id = p.getProperty('SHOPIFY_CLIENT_ID'), secret = p.getProperty('SHOPIFY_CLIENT_SECRET');
  if (!id || !secret) return '';
  const cache = CacheService.getScriptCache(), t = cache.get('shopify_jeton');
  if (t) return t;
  const r = UrlFetchApp.fetch('https://' + p.getProperty('SHOPIFY_STORE') + '/admin/oauth/access_token', {
    method: 'post', muteHttpExceptions: true,
    payload: { grant_type: 'client_credentials', client_id: id, client_secret: secret }
  });
  const j = JSON.parse(r.getContentText() || '{}');
  if (!j.access_token) throw new Error('Connexion Shopify refusée (' + r.getResponseCode() + ')');
  cache.put('shopify_jeton', j.access_token, Math.min(21600, Math.max(300, (Number(j.expires_in) || 3600) - 300)));
  return j.access_token;
}
function shopifyGql_(query, variables) {
  const shop = PropertiesService.getScriptProperties().getProperty('SHOPIFY_STORE');
  const r = UrlFetchApp.fetch('https://' + shop + '/admin/api/' + SHOPIFY_API + '/graphql.json', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'X-Shopify-Access-Token': shopifyJeton_() }, payload: JSON.stringify({ query, variables: variables || {} })
  });
  const j = JSON.parse(r.getContentText() || '{}');
  if (r.getResponseCode() >= 300 || j.errors) throw new Error('Shopify ' + r.getResponseCode() + ' : ' + JSON.stringify(j.errors || j).slice(0, 300));
  return j.data;
}

/** stock = { cle: { nom, dispo } } calculé par verifierStockBas_. */
function syncShopify_(stock) {
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('SHOPIFY_STORE') || !(p.getProperty('SHOPIFY_TOKEN') || p.getProperty('SHOPIFY_CLIENT_ID'))) return;
  if (cfg_().shopifySync === false) return;   // désactivé dans Réglages
  const cle = c => String(c || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  // On n'écrit dans Shopify que les couleurs dont le stock de l'app a changé depuis le dernier envoi :
  // une commande Shopify a déjà retiré son sac côté Shopify, l'app ne doit pas le remettre avant de la recevoir.
  let dernier = null; try { dernier = JSON.parse(p.getProperty('shopify_dernier') || 'null'); } catch (e) {}
  const change = {}; Object.keys(stock).forEach(k => { if (!dernier || dernier[k] !== stock[k].dispo) change[k] = true; });
  const memoriser = () => { const m = {}; Object.keys(stock).forEach(k => m[k] = stock[k].dispo); p.setProperty('shopify_dernier', JSON.stringify(m)); };
  if (!Object.keys(change).length) return;
  const data = shopifyGql_(`query StockVariantes($q: String) {
    products(first: 50, query: $q) {
      nodes {
        id
        title
        variants(first: 50) {
          nodes {
            selectedOptions { name value }
            inventoryItem {
              id
              tracked
              inventoryLevels(first: 5) {
                nodes {
                  location { id isActive }
                  quantities(names: ["available"]) { name quantity }
                }
              }
            }
          }
        }
      }
    }
  }`, { q: p.getProperty('SHOPIFY_PRODUITS') || null });
  const quantites = [], journal = [];
  (data.products.nodes || []).forEach(prod => (prod.variants.nodes || []).forEach(v => {
    const opt = (v.selectedOptions || []).find(o => /couleur|color|colour|لون/i.test(o.name));
    const art = opt && cle(article_(modeleProduit_(prod), opt.value));   // produit d'un autre modèle → « Tote · Beige »
    const s = opt && change[art] && stock[art];
    if (!s || !v.inventoryItem || !v.inventoryItem.tracked) return;
    const niv = (v.inventoryItem.inventoryLevels.nodes || []).find(n => n.location && n.location.isActive);
    if (!niv) return;
    const actuel = ((niv.quantities || []).find(q => q.name === 'available') || {}).quantity;
    // du stock a été ajouté dans Shopify depuis le dernier envoi (les commandes ne font que baisser) → il entre dans l'app
    const avantEnvoi = dernier && (art in dernier) ? Math.max(0, Number(dernier[art]) || 0) : null;
    if (avantEnvoi !== null && actuel != null && actuel > avantEnvoi && actuel - avantEnvoi <= 500 && cfg_().shopifyImport !== false) {
      const ajout = actuel - avantEnvoi;
      try { commit_([mvStock_('shopify-recu-' + numId_(v.inventoryItem.id) + '-' + Date.now(), s.nom, ajout, 'ajout', 'Ajouté dans Shopify')]); s.dispo += ajout; journal.push(s.nom + ' : +' + ajout + ' ajouté dans Shopify'); } catch (e) { Logger.log(e); }
    }
    const voulu = Math.max(0, s.dispo);
    if (actuel === voulu) return;
    quantites.push({ inventoryItemId: v.inventoryItem.id, locationId: niv.location.id, quantity: voulu, changeFromQuantity: actuel == null ? null : actuel });
    journal.push(prod.title + ' · ' + opt.value + ' : ' + actuel + ' → ' + voulu);
  }));
  let erreur = '';
  if (quantites.length) {
    const r = shopifyGql_(`mutation FixerStock($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
      inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
        inventoryAdjustmentGroup { reason }
        userErrors { code field message }
      }
    }`, { input: { name: 'available', reason: 'correction', quantities: quantites }, idempotencyKey: Utilities.getUuid() });
    const errs = r.inventorySetQuantities.userErrors || [];
    if (errs.length) erreur = errs.map(e => e.message).join(' ; ').slice(0, 200);
    else journaliser_('Shopify', 'Stock Shopify', journal.join(' | '));
  }
  if (!erreur) memoriser();   // en cas d'erreur, on réessaie au prochain passage
  commit_([{ update: { name: 'projects/' + PROJECT + '/databases/(default)/documents/meta/shopify',
    fields: versChamps_({ derniereSynchro: Date.now(), changements: quantites.length, erreur }) } }]);
  if (erreur) Logger.log('Shopify : ' + erreur);
}

/** Test manuel : synchronise le stock Shopify maintenant. */
function testShopify() { verifierStockBas_(); Logger.log('Terminé (voir meta/shopify dans l’app : Stock).'); }

/** Journal d'activité (écrit par le script : SENDIT, Shopify…). */
function journaliser_(user, action, detail) {
  try {
    appel_('post', BASE + '/journal', { fields: versChamps_({ ts: Date.now(), user: String(user), uid: 'script', action: String(action).slice(0, 60), detail: String(detail || '').slice(0, 300) }) });
  } catch (e) { Logger.log('Journal : ' + e); }
}

/* ---------------- Synchronisation Shopify → application + feuille (toutes les 10 min) ----------------
 * On ne travaille que dans Shopify ; le reste suit tout seul :
 *  • produits : chaque produit Shopify = un modèle de sac (le plus ancien = modèle principal, appelé juste par la couleur) ;
 *    nouveau produit → nouveau modèle ; nouvelle couleur → entre dans le stock avec la quantité Shopify ;
 *    prix, nom, photos et couleurs (pastilles Shopify) suivent Shopify ; produit archivé ou supprimé → ses couleurs sont masquées.
 *  • stock : du stock AJOUTÉ dans Shopify (réception, correction à la hausse) entre dans l'app ;
 *    les commandes, elles, passent par la feuille (comme avant) et l'app renvoie le disponible à Shopify.
 *  • feuille : onglet « Produits » tenu à jour, liste déroulante des couleurs de « Commandes » complétée,
 *    et pour une commande sans modèle, le modèle est deviné par la couleur et le prix.
 * Au tout premier passage, rien n'est ajouté au stock : les produits existants sont seulement mémorisés.
 * Réglages → « Ajouter les nouveaux produits » (shopifyImport) coupe les ajouts automatiques. */
const CAT_DELAI = 10 * 60e3;
const numId_ = gid => String(gid || '').split('/').pop();
function lireCatalogueShopify_() {
  const q = PropertiesService.getScriptProperties().getProperty('SHOPIFY_PRODUITS') || null;
  const corps = complet => `query Catalogue($q: String) { products(first: 50, query: $q, sortKey: CREATED_AT) { nodes {
      id title handle onlineStoreUrl status createdAt ${complet ? 'featuredMedia { preview { image { url } } } options { name optionValues { name swatch { color } } }' : ''}
      variants(first: 30) { nodes { id price selectedOptions { name value } ${complet ? 'media(first: 1) { nodes { preview { image { url } } } }' : ''}
        inventoryItem { tracked inventoryLevels(first: 3) { nodes { location { id isActive } quantities(names: ["available"]) { name quantity } } } } } } } } }`;
  let data;
  try { data = shopifyGql_(corps(true), { q }); } catch (e) { Logger.log('Catalogue (sans photos) : ' + e); data = shopifyGql_(corps(false), { q }); }
  const estCouleur = n => /couleur|color|colour|لون/i.test(n);
  const img = m => (m && m.preview && m.preview.image && m.preview.image.url) || '';
  return (data.products.nodes || []).map(p => {
    const pastilles = {};
    (p.options || []).filter(o => estCouleur(o.name)).forEach(o => (o.optionValues || []).forEach(v => { if (v.swatch && v.swatch.color) pastilles[sansAccent_(v.name)] = v.swatch.color; }));
    return {
      id: numId_(p.id), titre: String(p.title || '').trim(), url: String(p.onlineStoreUrl || ''), statut: String(p.status || ''), cree: Date.parse(p.createdAt) || 0, image: img(p.featuredMedia),
      variantes: (p.variants.nodes || []).map(v => {
        const opt = (v.selectedOptions || []).find(o => estCouleur(o.name));
        const couleur = String(opt ? opt.value : 'Unique').trim().slice(0, 30);
        const it = v.inventoryItem || {}, niv = ((it.inventoryLevels || {}).nodes || []).find(n => n.location && n.location.isActive);
        const qte = niv ? Number(((niv.quantities || []).find(x => x.name === 'available') || {}).quantity) || 0 : 0;
        return { id: numId_(v.id), couleur, prix: Number(v.price) || 0, qte, suivi: !!it.tracked && !!niv,
          image: img(((v.media || {}).nodes || [])[0]), hex: pastilles[sansAccent_(couleur)] || '' };
      })
    };
  });
}
/** Offres du site (bloc « Choisissez votre offre » du thème) : [{ q: 2, p: 149 }, …], lues sur la page publique du produit. */
function offresProduit_(url) {
  if (!url) return [];
  try {
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() !== 200) return null;
    const html = res.getContentText(), vu = {}, out = [];
    const re = /<[^>]*data-qty="(\d+)"[^>]*>/g; let m;
    while ((m = re.exec(html))) {
      const q = Number(m[1]), sm = m[0].match(/data-summary="([^"]*)"/);
      const px = sm ? sm[1].replace(/&nbsp;|\u00a0/g, ' ').match(/([\d][\d\s.,]*)\s*(?:dh|mad|درهم)/i) : null;
      const p = px ? Number(px[1].replace(/[\s.]/g, '').replace(',', '.')) : 0;
      if (q >= 1 && q <= 20 && p > 0 && !vu[q]) { vu[q] = 1; out.push({ q, p }); }
    }
    return out.sort((a, b) => a.q - b.q);
  } catch (e) { Logger.log('Offres ' + url + ' : ' + e); return null; }   // null = page illisible : on garde les dernières offres
}
/** Nom court d'un modèle tiré du titre Shopify (« Sac Tote Guvae » → « Tote »). */
function nomModele_(titre, pris) {
  let n = String(titre || '').replace(/·/g, ' ').replace(/\bguvae\b/ig, ' ').replace(/^\s*(sac|sacs|bag)\s+(a main\s+|à main\s+)?/i, ' ').replace(/\s+/g, ' ').trim();
  n = (n || String(titre || 'Modèle').trim()).slice(0, 18).trim();
  n = n.charAt(0).toUpperCase() + n.slice(1);
  let x = n, i = 2;
  while (pris.indexOf(sansAccent_(x)) >= 0) x = (n.slice(0, 15) + ' ' + i++).trim();
  return x;
}
const prixMin_ = prod => { const ps = prod.variantes.map(v => v.prix).filter(x => x > 0); return ps.length ? Math.min.apply(null, ps) : 0; };
const DOC_ = chemin => 'projects/' + PROJECT + '/databases/(default)/documents/' + chemin;
function mvStock_(id, couleur, qty, type, note) {
  return { update: { name: DOC_('stockMoves/' + id), fields: versChamps_({ couleur, qty, type, note, ts: Date.now(), user: 'Shopify', uid: 'script' }) }, currentDocument: { exists: false } };
}
function catalogue_(forcer) {
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('SHOPIFY_STORE') || !(p.getProperty('SHOPIFY_TOKEN') || p.getProperty('SHOPIFY_CLIENT_ID'))) return { ok: false, erreur: 'Shopify n’est pas connecté' };
  if (!forcer && Date.now() - Number(p.getProperty('catalogue_ts') || 0) < CAT_DELAI) return { ok: true, attente: true };
  p.setProperty('catalogue_ts', String(Date.now()));
  const META = DOC_('meta/catalogue');
  let produits;
  try { produits = lireCatalogueShopify_(); }
  catch (e) { commit_([{ update: { name: META, fields: versChamps_({ erreur: String(e).slice(0, 200), essai: Date.now() }) }, updateMask: { fieldPaths: ['erreur', 'essai'] } }]); return { ok: false, erreur: String(e).slice(0, 200) }; }
  produits.sort((a, b) => a.cree - b.cree);

  const premier = !p.getProperty('catalogue_produits');
  let connusP = [], connusV = [];
  try { connusP = JSON.parse(p.getProperty('catalogue_produits') || '[]'); connusV = JSON.parse(p.getProperty('catalogue_variantes') || '[]'); } catch (e) {}
  const cfg = cfg_(), auto = cfg.shopifyImport !== false;
  let modeles = modeles_().map(m => Object.assign({}, m));
  let couleurs = {}; try { couleurs = JSON.parse(cfg.couleurs || '{}') || {}; } catch (e) {}
  const avant = JSON.stringify([modeles, couleurs]);
  const dansStock = {};
  let page = '';
  do {
    const r = appel_('get', BASE + '/stockMoves?pageSize=300&mask.fieldPaths=couleur' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    (r.documents || []).forEach(d => { const c = depuisChamps_(d.fields || {}).couleur; if (c) dansStock[sansAccent_(c)] = true; });
    page = r.nextPageToken || '';
  } while (page);

  const ajouts = [], infos = [], writes = [], now = Date.now();
  // 1) Modèle principal = le plus ancien produit Shopify (s'il n'a pas encore de nom ou d'identifiant)
  const actifs = produits.filter(x => x.variantes.length);
  if (actifs.length && auto) {
    const pids = modeles.slice(1).map(m => String(m.pid || ''));
    const libre = actifs.find(x => pids.indexOf(x.id) < 0 && !modeleDeListe_(x.titre, modeles));
    if (!modeles.length) modeles = [{ nom: '', prix: 0, mots: '' }];
    if (libre && !modeles[0].pid) {
      if (!modeles[0].nom) { modeles[0].nom = nomModele_(libre.titre, modeles.slice(1).map(m => sansAccent_(m.nom))); infos.push('Modèle principal : « ' + modeles[0].nom + ' »'); }
      modeles[0].pid = libre.id;
    }
  }
  // 2) Chaque produit → son modèle ; nouveau produit → nouveau modèle
  produits.forEach(prod => {
    const nouveau = connusP.indexOf(prod.id) < 0;
    let i = modeles.findIndex(x => x.pid && String(x.pid) === prod.id);
    if (i < 0) { const nm = modeleDeListe_(prod.titre, modeles); if (nm) i = modeles.findIndex(x => x.nom === nm); }
    if (i < 0 && nouveau && auto && !premier && prod.variantes.length) {
      const nom = nomModele_(prod.titre, modeles.map(x => sansAccent_(x.nom)));
      modeles.push({ nom, prix: prixMin_(prod), mots: sansAccent_(prod.titre).slice(0, 120), pid: prod.id });
      i = modeles.length - 1;
      ajouts.push('Nouveau modèle « ' + nom + ' » (' + prod.titre + ')');
    }
    const m = i >= 0 ? modeles[i] : null;
    if (m && i > 0 && !m.pid) m.pid = prod.id;
    // prix et nom Shopify suivis (le nom court du modèle ne change pas, le titre complet sert à reconnaître les commandes)
    if (m && auto) {
      const px = prixMin_(prod);
      if (px > 0 && Number(m.prix) !== px) { infos.push('Prix ' + (m.nom || 'principal') + ' : ' + (m.prix || '—') + ' → ' + px + ' DH'); m.prix = px; }
      const t = sansAccent_(prod.titre);
      if (i > 0 && String(m.mots || '').split(',').map(sansAccent_).indexOf(t) < 0) m.mots = [t].concat(String(m.mots || '').split(',').map(x => x.trim()).filter(Boolean)).join(', ').slice(0, 120);
    }
    prod.modele = i > 0 ? m.nom : '';
    prod.connu = !!m || i === 0;
    const archive = prod.statut === 'ARCHIVED';
    prod.variantes.forEach(v => {
      v.article = article_(prod.modele, v.couleur);
      const k = sansAccent_(v.article);
      v.dansApp = !!dansStock[k];
      if (auto && !premier && !dansStock[k] && connusV.indexOf(v.id) < 0 && !archive) {
        dansStock[k] = true; v.dansApp = true;
        writes.push(mvStock_('shopify-' + v.id, v.article, Math.max(0, v.qte), 'initial', 'Ajouté depuis Shopify'));
        ajouts.push(v.article + ' : ' + Math.max(0, v.qte) + ' sac' + (Math.max(0, v.qte) > 1 ? 's' : ''));
      }
      // pastille de couleur Shopify (sauf si changée à la main dans Réglages : hex ≠ dernier hex Shopify) ; produit archivé → couleur masquée
      if (auto) {
        const c = couleurs[k] || {};
        if (v.hex && (!c.hex || c.hex === c.shopHex) && c.hex !== v.hex) couleurs[k] = Object.assign({}, c, { nom: v.article, hex: v.hex, shopHex: v.hex });
        const c2 = couleurs[k] || {};
        if (archive && !c2.cachee) couleurs[k] = Object.assign({}, c2, { nom: v.article, cachee: true, shopCache: 1 });
        if (!archive && c2.cachee && c2.shopCache) { const x = Object.assign({}, c2); delete x.cachee; delete x.shopCache; couleurs[k] = x; }
      }
    });
  });
  // produit supprimé de Shopify → ses couleurs sont masquées (elles réapparaissent si le produit revient)
  if (auto && !premier) {
    const vus = {}; produits.forEach(x => x.variantes.forEach(v => vus[sansAccent_(v.article)] = 1));
    let anciens = []; try { anciens = JSON.parse(p.getProperty('catalogue_articles') || '[]'); } catch (e) {}
    anciens.filter(n => !vus[sansAccent_(n)]).forEach(n => { const k = sansAccent_(n), c = couleurs[k] || {}; if (!c.cachee) { couleurs[k] = Object.assign({}, c, { nom: c.nom || n, cachee: true, shopCache: 1 }); infos.push('Retiré de Shopify : ' + (c.nom || n)); } });
  }
  // 3) Stock AJOUTÉ dans Shopify → entre dans l'app (dernier = ce que l'app a envoyé à Shopify)
  let dernier = null; try { dernier = JSON.parse(p.getProperty('shopify_dernier') || 'null'); } catch (e) {}
  if (auto && dernier && cfg.shopifySync !== false) {
    produits.forEach(prod => prod.variantes.forEach(v => {
      const k = sansAccent_(v.article);
      if (!v.suivi || !(k in dernier) || connusV.indexOf(v.id) < 0) return;
      const ajout = v.qte - Math.max(0, Number(dernier[k]) || 0);
      if (ajout <= 0 || ajout > 500) return;
      writes.push(mvStock_('shopify-recu-' + v.id + '-' + now, v.article, ajout, 'ajout', 'Ajouté dans Shopify'));
      dernier[k] = (Number(dernier[k]) || 0) + ajout;
      ajouts.push(v.article + ' : +' + ajout + ' (ajouté dans Shopify)');
    }));
    p.setProperty('shopify_dernier', JSON.stringify(dernier));
  }
  if (JSON.stringify([modeles, couleurs]) !== avant) {
    const mods = modeles.filter((m, i) => i === 0 || m.nom);
    writes.push({ update: { name: DOC_('config/app'), fields: versChamps_({ modeles: JSON.stringify(mods).slice(0, 4000), couleurs: JSON.stringify(couleurs).slice(0, 5000), ts: now, user: 'Shopify', uid: 'script' }) },
      updateMask: { fieldPaths: ['modeles', 'couleurs', 'ts', 'user', 'uid'] } });
    CFG_ = null;
  }
  p.setProperty('catalogue_produits', JSON.stringify(produits.map(x => x.id)));
  p.setProperty('catalogue_variantes', JSON.stringify([].concat.apply([], produits.map(x => x.variantes.map(v => v.id)))));
  p.setProperty('catalogue_articles', JSON.stringify([].concat.apply([], produits.map(x => x.variantes.map(v => v.article)))));
  // pour deviner le modèle d'une commande de la feuille (couleur + prix)
  p.setProperty('catalogue_modeles', JSON.stringify(produits.filter(x => x.statut !== 'ARCHIVED').map(x => ({ m: x.modele, c: x.variantes.map(v => sansAccent_(v.couleur)), p: x.variantes.map(v => v.prix) }))));
  let offresAvant = {}; try { offresAvant = JSON.parse(p.getProperty('catalogue_offres') || '{}'); } catch (e) {}
  produits.forEach(x => { const o = x.statut === 'ACTIVE' ? offresProduit_(x.url) : []; x.offres = o === null ? (offresAvant[x.id] || []) : o.filter(y => y.q > 1); });
  p.setProperty('catalogue_offres', JSON.stringify(produits.reduce((a, x) => (a[x.id] = x.offres, a), {})));
  const liste = produits.map(x => ({ id: x.id, titre: x.titre.slice(0, 80), modele: x.modele, statut: x.statut, cree: x.cree, image: x.image.slice(0, 300), offres: x.offres,
    couleurs: x.variantes.map(v => ({ nom: v.couleur, article: v.article, prix: v.prix, qte: v.qte, app: v.dansApp, image: v.image.slice(0, 300), hex: v.hex })) }));
  const journalTxt = ajouts.concat(infos);
  writes.push({ update: { name: META, fields: versChamps_({ liste: JSON.stringify(liste).slice(0, 900000), ts: now, erreur: '', ajouts: journalTxt.join(' | ').slice(0, 500), ajoutsTs: ajouts.length ? now : Number(p.getProperty('catalogue_ajouts_ts') || 0) }) } });
  if (ajouts.length) p.setProperty('catalogue_ajouts_ts', String(now));
  writes.forEach(w => { try { commit_([w]); } catch (e) { Logger.log('Catalogue : ' + e); } });
  try { feuilleProduits_(liste); } catch (e) { Logger.log('Feuille Produits : ' + e); }
  try { listeCouleursFeuille_(liste); } catch (e) { Logger.log('Liste des couleurs : ' + e); }
  if (journalTxt.length) journaliser_('Shopify', ajouts.length ? 'Produits Shopify ajoutés' : 'Shopify synchronisé', journalTxt.join(' | '));
  if (ajouts.length && cfg.notifStock !== false) envoyerNotif_('🆕 Shopify → app', ajouts.slice(0, 3).join(' · ') + (ajouts.length > 3 ? '…' : ''));
  if (ajouts.some(a => a.indexOf('ajouté dans Shopify') >= 0)) { try { verifierStockBas_(); } catch (e) {} }
  return { ok: true, produits: liste.length, ajouts: journalTxt };
}
/** Comme modeleDe_ mais sur une liste donnée, en prenant le mot le plus long qui correspond. */
function modeleDeListe_(texte, l) {
  const t = sansAccent_(texte); if (!t) return '';
  let best = '', taille = 0;
  for (let i = 1; i < l.length; i++) {
    [l[i].nom].concat(String(l[i].mots || '').split(',')).map(sansAccent_).filter(Boolean)
      .forEach(m => { if (t.indexOf(m) >= 0 && m.length > taille) { best = l[i].nom; taille = m.length; } });
  }
  return best;
}
/** Commande de la feuille sans modèle : on le devine — la couleur n'existe que dans un produit, sinon le prix départage. */
let CAT_MODELES_ = null;
function modeleCommande_(couleur, prix) {
  if (CAT_MODELES_ === null) { try { CAT_MODELES_ = JSON.parse(PropertiesService.getScriptProperties().getProperty('catalogue_modeles') || '[]'); } catch (e) { CAT_MODELES_ = []; } }
  const c = sansAccent_(couleur); if (!c || CAT_MODELES_.length < 2) return '';
  const l = CAT_MODELES_.filter(x => x.c.indexOf(c) >= 0);
  if (l.length === 1) return l[0].m;
  const parPrix = l.filter(x => x.p.indexOf(Number(prix)) >= 0);
  return parPrix.length === 1 ? parPrix[0].m : '';
}
/** Onglet « Produits » de la feuille : la liste Shopify, réécrite seulement quand elle change. */
function feuilleProduits_(liste) {
  const lignes = [['Produit Shopify', 'Modèle', 'Couleur', 'Nom dans l’app', 'Prix (DH)', 'Stock Shopify', 'Statut', 'Dans l’app', 'Offres (site)']];
  const offres = x => (x.offres || []).map(o => o.q + ' = ' + o.p + ' DH').join(' · ');
  liste.forEach(x => x.couleurs.forEach(c => lignes.push([x.titre, x.modele || 'Principal', c.nom, c.article, c.prix, c.qte,
    ({ ACTIVE: 'Actif', DRAFT: 'Brouillon', ARCHIVED: 'Archivé' })[x.statut] || x.statut, c.app ? 'Oui' : 'Non', offres(x)])));
  const empreinte = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(lignes)));
  const p = PropertiesService.getScriptProperties();
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName('Produits');
  if (sh && p.getProperty('produits_hash') === empreinte) return;
  if (!sh) sh = ss.insertSheet('Produits');
  sh.clearContents();
  sh.getRange(1, 1, lignes.length, lignes[0].length).setValues(lignes);
  sh.getRange(1, 1, 1, lignes[0].length).setFontWeight('bold');
  sh.setFrozenRows(1);
  sh.getRange(1, 1).setNote('Rempli automatiquement depuis Shopify par l’application Guvae. Les changements faits ici sont remplacés.');
  p.setProperty('produits_hash', empreinte);
}
/** Colonne « Couleur » de « Commandes » : si elle a une liste déroulante, on y ajoute les couleurs Shopify (sans rien retirer). */
function listeCouleursFeuille_(liste) {
  const sh = SpreadsheetApp.getActive().getSheetByName(SHEET); if (!sh) return;
  const col = colonnes_(sh).couleur; if (!col || sh.getMaxRows() < 2) return;
  const plage = sh.getRange(2, col, sh.getMaxRows() - 1, 1), regle = plage.getCell(1, 1).getDataValidation();
  if (!regle || regle.getCriteriaType() !== SpreadsheetApp.DataValidationCriteria.VALUE_IN_LIST) return;
  const deja = regle.getCriteriaValues()[0] || [], cles = deja.map(sansAccent_);
  const nouv = [];
  liste.filter(x => x.statut !== 'ARCHIVED').forEach(x => x.couleurs.forEach(c => { const k = sansAccent_(c.nom); if (cles.indexOf(k) < 0) { cles.push(k); nouv.push(c.nom); } }));
  if (!nouv.length) return;
  plage.setDataValidation(regle.copy().requireValueInList(deja.concat(nouv), regle.getCriteriaValues()[1] !== false).build());
  journaliser_('Shopify', 'Feuille : couleurs ajoutées', nouv.join(', '));
}
/** Test manuel : lit le catalogue Shopify maintenant. */
function testCatalogue() { Logger.log(JSON.stringify(catalogue_(true))); }

/* ---------------- Renommer un modèle ----------------
 * Le nom d'un modèle fait partie du nom de ses articles (« Charm · Unique ») : le stock, les commandes, les colis,
 * les prix d'achat et la feuille changent ensemble, sinon le stock et les commandes ne se retrouvent plus.
 * Sans effet si on le relance. Le journal d'activité garde l'ancien nom (historique). */
function renommerModele_(ancien, nouveau, essai) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const p = PropertiesService.getScriptProperties(), K = sansAccent_(ancien), pre = K + SEP_MODELE;
    const change = a => sansAccent_(a).indexOf(pre) === 0 ? nouveau + String(a).trim().slice(String(ancien).length) : null;
    CFG_ = null;
    const modeles = modeles_().map(m => Object.assign({}, m));
    let i = modeles.findIndex((m, j) => j > 0 && sansAccent_(m.nom) === K);
    if (i < 0) i = modeles.findIndex((m, j) => j > 0 && m.nom === nouveau);
    if (i < 0) throw new Error('Modèle « ' + ancien + ' » introuvable');
    if (modeles.some((m, j) => j !== i && sansAccent_(m.nom) === sansAccent_(nouveau))) throw new Error('« ' + nouveau + ' » existe déjà');
    modeles[i].nom = nouveau;
    // l'ancien nom seul ne sert plus à reconnaître ce modèle (sinon un futur « Charm … » serait confondu avec lui)
    modeles[i].mots = [sansAccent_(nouveau)].concat(String(modeles[i].mots || '').split(',').map(x => x.trim())).filter((x, j, l) => x && sansAccent_(x) !== K && l.indexOf(x) === j).join(', ').slice(0, 120);
    const recle = o => { const r = {}; Object.keys(o || {}).forEach(k => { const n = change(k); r[n ? sansAccent_(n) : k] = o[k]; }); return r; };
    let couleurs = {}; try { couleurs = JSON.parse(cfg_().couleurs || '{}') || {}; } catch (e) {}
    couleurs = recle(couleurs); Object.keys(couleurs).forEach(k => { const n = change(couleurs[k] && couleurs[k].nom); if (n) couleurs[k] = Object.assign({}, couleurs[k], { nom: n }); });

    const writes = [{ update: { name: DOC_('config/app'), fields: versChamps_({ modeles: JSON.stringify(modeles), couleurs: JSON.stringify(couleurs) }) }, updateMask: { fieldPaths: ['modeles', 'couleurs'] }, currentDocument: { exists: true } }];
    const n = {};
    ['stockMoves', 'orders', 'colis', 'couts'].forEach(col => {
      n[col] = 0; let page = '';
      do {
        const r = appel_('get', BASE + '/' + col + '?pageSize=300' + (col === 'couts' ? '' : '&mask.fieldPaths=couleur') + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
        (r.documents || []).forEach(d => {
          const f = depuisChamps_(d.fields || {}), a = change(f.couleur); if (!a) return;
          n[col]++;
          if (col === 'couts') {   // la clé du document est le nom de l'article
            writes.push({ update: { name: DOC_('couts/' + sansAccent_(a)), fields: Object.assign({}, d.fields, versChamps_({ couleur: a })) } });
            if (d.name !== DOC_('couts/' + sansAccent_(a))) writes.push({ delete: d.name });
          } else writes.push({ update: { name: d.name, fields: versChamps_({ couleur: a }) }, updateMask: { fieldPaths: ['couleur'] }, currentDocument: { exists: true } });
        });
        page = r.nextPageToken || '';
      } while (page);
    });
    if (writes.length > 480) throw new Error('Trop de documents : ' + writes.length);

    const sh = SpreadsheetApp.getActive().getSheetByName(SHEET), COL = colonnes_(sh), nb = sh.getLastRow() - 1, cells = [];
    if (nb > 0) ['modele', 'couleur'].forEach(c => {
      if (!COL[c]) return;
      sh.getRange(2, COL[c], nb, 1).getDisplayValues().forEach((v, j) => {
        const x = c === 'modele' && sansAccent_(v[0]) === K ? nouveau : change(v[0]);
        if (x) cells.push([j + 2, COL[c], x]);
      });
    });
    n.feuille = cells.length;
    if (essai) return n;

    cells.forEach(c => sh.getRange(c[0], c[1]).setValue(c[2]));
    SpreadsheetApp.flush();
    commit_(writes);   // tout ou rien
    CFG_ = null; cacheVider_('colisB');
    const json = (k, f) => { const t = p.getProperty(k); if (t) p.setProperty(k, JSON.stringify(f(JSON.parse(t)))); };
    json('shopify_dernier', recle);
    json('catalogue_articles', l => l.map(a => change(a) || a));
    json('catalogue_modeles', l => l.map(x => sansAccent_(x.m) === K ? Object.assign({}, x, { m: nouveau }) : x));
    Object.keys(p.getProperties()).filter(k => k.indexOf('stockbas_' + pre) === 0).forEach(k => {
      p.setProperty('stockbas_' + sansAccent_(change(k.slice(9))), p.getProperty(k)); p.deleteProperty(k);
    });
    journaliser_('Shopify', 'Modèle renommé', ancien + ' → ' + nouveau);
    return n;
  } finally { lock.releaseLock(); }
}
/** Essai : compte seulement ce qui changerait. */
function essaiRenommerCharm() { Logger.log('Changerait : ' + JSON.stringify(renommerModele_('Charm', 'Charm Capybara', true))); }
/** « Charm » s'appelle « Charm Capybara » sur le site (23/12/2026). */
function renommerCharm() {
  Logger.log('Renommé : ' + JSON.stringify(renommerModele_('Charm', 'Charm Capybara')));
  synchroniser();                                          // feuille → commandes et pages de suivi
  Logger.log('Catalogue : ' + JSON.stringify(catalogue_(true)));
}
