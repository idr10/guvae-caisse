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
    if (c.tel9) (parTel[c.tel9] = parTel[c.tel9] || []).push(Number(c.ts) || 0);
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
    if (st === 'annule' || st === 'pas de reponse') return;                     // le sac revient
    const t9 = String(o.tel || '').replace(/\D/g, '').slice(-9), ts = Number(o.ts) || 0;
    if (!o.main && t9 && (parTel[t9] || []).some(t => t >= ts - 864e5)) return;  // le colis SENDIT compte déjà
    if (st === 'livre') { if (o.main || (ts >= FEN && ts >= debut)) { s.vendu++; s.possede--; } return; }
    if (!o.main && ts < FEN) return;
    if (o.main && st === 'confirme') s.enCours++; else s.reserve++;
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
    lignes.map(r => ({ tel: r.tel, couleur: r.couleur, statut: r.statut, ts: r.ts, main: !!main[r.id] })), Date.now());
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

/* ---------------- Catalogue Shopify → application + feuille « Produits » ----------------
 * Toutes les 10 min (et sur demande depuis Réglages → Produits) :
 *  • la liste des produits Shopify est copiée dans meta/catalogue (lue par l'app) et dans l'onglet « Produits » de la feuille ;
 *  • un NOUVEAU produit (créé après la mise en route) devient un modèle de sac dans Réglages (nom, prix, mots du titre)
 *    et ses couleurs entrent dans le stock de l'app avec la quantité indiquée dans Shopify ;
 *  • une nouvelle couleur d'un produit déjà connu entre aussi dans le stock.
 * Au tout premier passage, rien n'est ajouté : les produits existants sont seulement mémorisés.
 * Réglages → « Ajouter automatiquement les nouveaux produits » (shopifyImport) permet de couper l'ajout. */
const CAT_DELAI = 10 * 60e3;
const numId_ = gid => String(gid || '').split('/').pop();
function lireCatalogueShopify_() {
  const q = PropertiesService.getScriptProperties().getProperty('SHOPIFY_PRODUITS') || null;
  const corps = img => `query Catalogue($q: String) { products(first: 100, query: $q, sortKey: CREATED_AT) { nodes {
      id title status createdAt ${img ? 'featuredMedia { preview { image { url } } }' : ''}
      variants(first: 50) { nodes { id price inventoryQuantity selectedOptions { name value } } } } } }`;
  let data;
  try { data = shopifyGql_(corps(true), { q }); } catch (e) { data = shopifyGql_(corps(false), { q }); }   // sans l'image si le droit manque
  return (data.products.nodes || []).map(p => ({
    id: numId_(p.id), titre: String(p.title || '').trim(), statut: String(p.status || ''), cree: Date.parse(p.createdAt) || 0,
    image: (p.featuredMedia && p.featuredMedia.preview && p.featuredMedia.preview.image && p.featuredMedia.preview.image.url) || '',
    variantes: (p.variants.nodes || []).map(v => {
      const opt = (v.selectedOptions || []).find(o => /couleur|color|colour|لون/i.test(o.name));
      return { id: numId_(v.id), couleur: String(opt ? opt.value : 'Unique').trim().slice(0, 30), prix: Number(v.price) || 0, qte: Number(v.inventoryQuantity) || 0 };
    })
  }));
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
function catalogue_(forcer) {
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('SHOPIFY_STORE') || !(p.getProperty('SHOPIFY_TOKEN') || p.getProperty('SHOPIFY_CLIENT_ID'))) return { ok: false, erreur: 'Shopify n’est pas connecté' };
  if (!forcer && Date.now() - Number(p.getProperty('catalogue_ts') || 0) < CAT_DELAI) return { ok: true, attente: true };
  p.setProperty('catalogue_ts', String(Date.now()));
  const META = 'projects/' + PROJECT + '/databases/(default)/documents/meta/catalogue';
  let produits;
  try { produits = lireCatalogueShopify_(); }
  catch (e) { commit_([{ update: { name: META, fields: versChamps_({ erreur: String(e).slice(0, 200), essai: Date.now() }) }, updateMask: { fieldPaths: ['erreur', 'essai'] } }]); return { ok: false, erreur: String(e).slice(0, 200) }; }

  const premier = !p.getProperty('catalogue_produits');
  let connusP = [], connusV = [];
  try { connusP = JSON.parse(p.getProperty('catalogue_produits') || '[]'); connusV = JSON.parse(p.getProperty('catalogue_variantes') || '[]'); } catch (e) {}
  const cfg = cfg_(), auto = cfg.shopifyImport !== false && !premier;
  let modeles = modeles_().map(m => Object.assign({}, m));
  const modelesAvant = JSON.stringify(modeles);
  // articles déjà dans le stock de l'app
  const dansStock = {};
  let page = '';
  do {
    const r = appel_('get', BASE + '/stockMoves?pageSize=300&mask.fieldPaths=couleur' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    (r.documents || []).forEach(d => { const c = depuisChamps_(d.fields || {}).couleur; if (c) dansStock[sansAccent_(c)] = true; });
    page = r.nextPageToken || '';
  } while (page);

  const ajouts = [], writes = [], now = Date.now();
  produits.forEach(prod => {
    const nouveau = connusP.indexOf(prod.id) < 0;
    // modèle du produit : d'abord par son identifiant Shopify, sinon par les mots du titre
    let m = modeles.find((x, i) => i > 0 && String(x.pid || '') === prod.id);
    let nomM = m ? m.nom : modeleDeListe_(prod.titre, modeles);
    if (nouveau && auto && !m && !nomM && prod.variantes.length) {
      // Nouveau produit qui ne correspond à aucun modèle → nouveau modèle de sac
      if (!modeles.length || !modeles[0].nom) modeles = [{ nom: 'Classique', prix: 0, mots: '' }].concat(modeles.slice(1));
      nomM = nomModele_(prod.titre, modeles.map(x => sansAccent_(x.nom)));
      const ps = prod.variantes.map(v => v.prix).filter(x => x > 0);
      modeles.push({ nom: nomM, prix: ps.length ? Math.min.apply(null, ps) : 0, mots: sansAccent_(prod.titre).slice(0, 120), pid: prod.id });
      ajouts.push('Nouveau modèle « ' + nomM + ' » (' + prod.titre + ')');
    } else if (m === undefined && nomM && nouveau) {
      const x = modeles.find((y, i) => i > 0 && y.nom === nomM); if (x && !x.pid) x.pid = prod.id;
    }
    prod.modele = nomM || '';
    prod.variantes.forEach(v => {
      v.article = article_(prod.modele, v.couleur);
      const k = sansAccent_(v.article);
      v.dansApp = !!dansStock[k];
      if (auto && !dansStock[k] && connusV.indexOf(v.id) < 0) {
        // Nouvelle couleur : entre dans le stock avec la quantité Shopify
        dansStock[k] = true; v.dansApp = true;
        writes.push({ update: { name: 'projects/' + PROJECT + '/databases/(default)/documents/stockMoves/shopify-' + v.id,
          fields: versChamps_({ couleur: v.article, qty: Math.max(0, v.qte), type: 'initial', note: 'Ajouté depuis Shopify', ts: now + writes.length, user: 'Shopify', uid: 'script' }) },
          currentDocument: { exists: false } });
        ajouts.push(v.article + ' : ' + Math.max(0, v.qte) + ' sac' + (Math.max(0, v.qte) > 1 ? 's' : ''));
      }
    });
  });
  if (JSON.stringify(modeles) !== modelesAvant) {
    writes.push({ update: { name: 'projects/' + PROJECT + '/databases/(default)/documents/config/app', fields: versChamps_({ modeles: JSON.stringify(modeles), ts: now, user: 'Shopify', uid: 'script' }) },
      updateMask: { fieldPaths: ['modeles', 'ts', 'user', 'uid'] } });
    CFG_ = null;
  }
  // mémoire : tous les produits et variantes vus
  p.setProperty('catalogue_produits', JSON.stringify(produits.map(x => x.id)));
  p.setProperty('catalogue_variantes', JSON.stringify([].concat.apply([], produits.map(x => x.variantes.map(v => v.id)))));
  const liste = produits.map(x => ({ id: x.id, titre: x.titre.slice(0, 80), modele: x.modele, statut: x.statut, cree: x.cree, image: x.image.slice(0, 300),
    couleurs: x.variantes.map(v => ({ nom: v.couleur, article: v.article, prix: v.prix, qte: v.qte, app: v.dansApp })) }));
  writes.push({ update: { name: META, fields: versChamps_({ liste: JSON.stringify(liste).slice(0, 900000), ts: now, erreur: '', ajouts: ajouts.join(' | ').slice(0, 500), ajoutsTs: ajouts.length ? now : Number(p.getProperty('catalogue_ajouts_ts') || 0) }) } });
  if (ajouts.length) p.setProperty('catalogue_ajouts_ts', String(now));
  // les écritures une par une pour qu'un stock déjà créé (exists:false) ne bloque pas le reste
  writes.forEach(w => { try { commit_([w]); } catch (e) { Logger.log('Catalogue : ' + e); } });
  try { feuilleProduits_(liste); } catch (e) { Logger.log('Feuille Produits : ' + e); }
  if (ajouts.length) {
    journaliser_('Shopify', 'Produits Shopify ajoutés', ajouts.join(' | '));
    if (cfg.notifStock !== false) envoyerNotif_('🆕 Nouveau dans Shopify', ajouts.slice(0, 3).join(' · ') + (ajouts.length > 3 ? '…' : '') + ' — ajouté à l’app');
  }
  return { ok: true, produits: liste.length, ajouts };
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
/** Onglet « Produits » de la feuille : la liste Shopify, réécrite seulement quand elle change. */
function feuilleProduits_(liste) {
  const lignes = [['Produit Shopify', 'Modèle', 'Couleur', 'Nom dans l’app', 'Prix (DH)', 'Stock Shopify', 'Statut', 'Dans l’app']];
  liste.forEach(x => x.couleurs.forEach(c => lignes.push([x.titre, x.modele || 'Principal', c.nom, c.article, c.prix, c.qte,
    ({ ACTIVE: 'Actif', DRAFT: 'Brouillon', ARCHIVED: 'Archivé' })[x.statut] || x.statut, c.app ? 'Oui' : 'Non'])));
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
/** Test manuel : lit le catalogue Shopify maintenant. */
function testCatalogue() { Logger.log(JSON.stringify(catalogue_(true))); }
