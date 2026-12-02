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
const SEUIL_STOCK_BAS = 5;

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
function verifierStockBas_(colisConnus) {   // colisConnus : liste déjà en mémoire (évite de tout relire)
  const lister = (col, champs) => {
    const out = []; let page = '';
    do {
      const r = appel_('get', BASE + '/' + col + '?pageSize=300' + champs.map(c => '&mask.fieldPaths=' + c).join('') + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
      (r.documents || []).forEach(d => out.push(depuisChamps_(d.fields || {})));
      page = r.nextPageToken || '';
    } while (page);
    return out;
  };
  const cle = c => String(c || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const stK = s => String(s || '').toUpperCase().replace(/_/g, '');
  const EN_COURS = ['PENDING', 'TOPREPARE', 'NEWDESTINATION', 'TOPICKUP', 'PICKEDUP', 'WAREHOUSE', 'TRANSIT', 'DISTRIBUTED', 'UNREACHABLE', 'POSTPONED', 'DELIVERING'];
  const stock = {};
  lister('stockMoves', ['couleur', 'qty']).forEach(m => {
    const k = cle(m.couleur); if (!k) return;
    stock[k] = stock[k] || { nom: String(m.couleur).trim(), dispo: 0 };
    stock[k].dispo += Number(m.qty) || 0;
  });
  (colisConnus || lister('colis', ['couleur', 'statut', 'avant'])).forEach(c => {
    const s = stock[cle(c.couleur)]; if (!s) return;
    const st = stK(c.statut);
    if (st === 'DELIVERED') { if (!c.avant) s.dispo--; }
    else if (EN_COURS.indexOf(st) >= 0) s.dispo--;
  });
  // Commandes livrées à la main (sans SENDIT)
  // seulement les commandes livrées à la main (petite requête, pas toutes les commandes)
  appel_('post', BASE + ':runQuery', { structuredQuery: {
    from: [{ collectionId: 'orders' }],
    where: { fieldFilter: { field: { fieldPath: 'livraison' }, op: 'EQUAL', value: { stringValue: 'main' } } }
  } }).filter(x => x.document).map(x => depuisChamps_(x.document.fields || {})).forEach(o => {
    const s = stock[cle(o.couleur)]; if (!s) return;
    if (o.statut === 'Livré' || o.statut === 'Confirmé') s.dispo--;
  });
  const props = PropertiesService.getScriptProperties();
  Object.keys(stock).forEach(k => {
    const s = stock[k], prop = 'stockbas_' + k, dernier = props.getProperty(prop);
    if (s.dispo <= SEUIL_STOCK_BAS) {
      // On prévient une fois à chaque nouveau palier (5, 4, 3…), pas à chaque passage du script
      if (dernier === null || s.dispo < Number(dernier)) {
        envoyerNotif_(s.dispo <= 0 ? '⚠️ Rupture de stock' : '⚠️ Stock bas',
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
  if (!l.length) return;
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
  if (!dus.length) return;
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
  const cle = c => String(c || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const data = shopifyGql_(`query StockVariantes($q: String) {
    products(first: 50, query: $q) {
      nodes {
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
    const s = opt && stock[cle(opt.value)];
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
