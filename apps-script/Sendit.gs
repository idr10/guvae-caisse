/**
 * Guvae — colis SENDIT → application (gestion de stock)
 *
 * Récupère les colis depuis l'API SENDIT, retrouve la couleur du sac grâce au téléphone
 * (feuille « Commandes ») et les enregistre dans Firestore (collection « colis »).
 * L'application calcule ensuite : Disponible / En attente / Vendu pour chaque couleur.
 *
 * Les clés API ne sont PAS dans ce code : elles se mettent dans
 * Paramètres du projet → Propriétés du script : SENDIT_PUBLIC et SENDIT_SECRET.
 */

const SENDIT = 'https://app.sendit.ma/api/v1';
const SENDIT_LIBELLES = {
  PENDING: 'En attente', TO_PREPARE: 'À préparer', NEW_DESTINATION: 'À changer', TO_PICKUP: 'Ramassage en cours',
  PICKEDUP: 'Ramassé', WAREHOUSE: 'Entrepôt', TRANSIT: 'En transit', DISTRIBUTED: 'Distribué', UNREACHABLE: 'Injoignable',
  POSTPONED: 'Reporté', DELIVERING: 'En cours de livraison', DELIVERED: 'Livré', CANCELED: 'Annulé', REJECTED: 'Refusé'
};

/** Stock de départ (compté le 29/11/2026, colis en route et annulés compris). À lancer une seule fois. */
function initialiserStock() {
  const existe = appel_('get', BASE + '/stockMoves?pageSize=1');
  if ((existe.documents || []).length) { Logger.log('Stock déjà initialisé : rien à faire.'); return; }
  const now = Date.now();
  const writes = [['Camel', 28], ['Beige', 31], ['Noir', 13]].map(([couleur, qty], i) => ({
    update: {
      name: 'projects/' + PROJECT + '/databases/(default)/documents/stockMoves/initial-' + couleur.toLowerCase(),
      fields: versChamps_({ couleur, qty, type: 'initial', note: 'Stock de départ', ts: now + i, user: 'Oussama', uid: 'script' })
    }
  }));
  commit_(writes);
  Logger.log('Stock initial créé.');
}

/* ---------------- Connexion à l'API SENDIT ---------------- */
function senditJeton_(forcer) {
  const cache = CacheService.getScriptCache();
  if (!forcer) { const t = cache.get('sendit_jeton'); if (t) return t; }
  const p = PropertiesService.getScriptProperties();
  const pub = p.getProperty('SENDIT_PUBLIC'), sec = p.getProperty('SENDIT_SECRET');
  if (!pub || !sec) throw new Error('Clés SENDIT manquantes : ajoutez SENDIT_PUBLIC et SENDIT_SECRET dans les propriétés du script.');
  const r = UrlFetchApp.fetch(SENDIT + '/login', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ public_key: pub, secret_key: sec })
  });
  const j = JSON.parse(r.getContentText() || '{}');
  if (!j.success || !j.data || !j.data.token) throw new Error('Connexion SENDIT refusée (' + r.getResponseCode() + ')');
  cache.put('sendit_jeton', j.data.token, 3000);
  return j.data.token;
}
function senditGet_(chemin) {
  for (let essai = 0; essai < 2; essai++) {
    const r = UrlFetchApp.fetch(SENDIT + chemin, {
      headers: { Authorization: 'Bearer ' + senditJeton_(essai > 0), Accept: 'application/json' }, muteHttpExceptions: true
    });
    if (r.getResponseCode() === 401) continue;            // jeton expiré : on se reconnecte
    if (r.getResponseCode() >= 300) throw new Error('SENDIT ' + r.getResponseCode() + ' : ' + r.getContentText().slice(0, 300));
    return JSON.parse(r.getContentText());
  }
  throw new Error('SENDIT : authentification impossible');
}

/* ---------------- Synchronisation des colis ---------------- */
function synchroniserSendit() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SENDIT_PUBLIC')) return;        // pas encore configuré
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  let majCommandes = false;
  try {
    const premier = !props.getProperty('sendit_init');
    const limite = Date.now() - 45 * 864e5;                // au-delà de 45 jours, les colis ne bougent plus

    // 1) Colis SENDIT (du plus récent au plus ancien)
    const colis = [];
    for (let page = 1; page <= 200; page++) {
      const res = senditGet_('/deliveries?page=' + page);
      const lot = res.data || [];
      lot.forEach(c => colis.push(c));
      if (!lot.length || page >= (res.last_page || 1)) break;
      if (!premier && lot.every(c => dateSendit_(c.last_action_at) < limite)) break;
    }

    // 2) Couleur : on retrouve la commande de la feuille avec le même téléphone
    const sh = SpreadsheetApp.getActive().getSheetByName(SHEET);
    const COL = colonnes_(sh);
    const parTel = {};
    lireLignes_(sh, COL).forEach(r => {
      const t9 = String(r.tel).replace(/\D/g, '').slice(-9);
      if (t9 && r.couleur) (parTel[t9] = parTel[t9] || []).push({ ts: r.ts, couleur: r.couleur });
    });
    const couleurDe = (t9, quand) => {
      const l = (parTel[t9] || []).slice().sort((a, b) => b.ts - a.ts);
      if (!l.length) return '';
      const avant = l.find(x => !x.ts || !quand || x.ts <= quand + 864e5);
      return (avant || l[l.length - 1]).couleur;
    };

    // 3) Comparaison avec ce qui est déjà dans l'application
    const existants = listerColis_();
    const changes = [];
    let bouge = premier;            // un statut de colis a changé → commandes + stock bas à revoir
    const codesBouges = [];
    const writes = [];
    colis.forEach(c => {
      if (!c || !c.code) return;
      const t9 = String(c.phone || '').replace(/\D/g, '').slice(-9);
      const quand = dateSendit_(c.last_action_at);
      const ex = existants[c.code];
      const couleur = ex && ex.couleurManuelle ? ex.couleur : (couleurDe(t9, quand) || (ex ? ex.couleur : ''));
      const statut = String(c.status || '');
      const champs = {
        code: c.code, tel9: t9, statut, libelle: libelleSendit_(statut),
        retour: String(c.status_return || ''), montant: Number(c.amount) || 0, frais: Number(c.fee) || 0,
        ville: (c.district && c.district.ville) || '', derniereAction: String(c.last_action_at || ''), ts: quand || 0,
        couleur
      };
      // Colis déjà livrés au moment du comptage du stock : ils ne doivent pas être retirés une 2e fois
      if (!ex) champs.avant = premier && statut === 'DELIVERED';
      // Date de livraison figée la 1re fois (le paiement SENDIT se base dessus, pas sur la dernière action)
      if (statut.toUpperCase() === 'DELIVERED' && !(ex && ex.livreAt)) champs.livreAt = quand || Date.now();
      champs.h = md5_(JSON.stringify([statut, champs.libelle, champs.retour, couleur, champs.derniereAction, champs.montant, champs.frais]));
      if (ex && ex.h === champs.h) return;
      const k = statut.toUpperCase().replace(/_/g, '');
      if (!ex || String(ex.statut || '') !== statut) { bouge = true; codesBouges.push(c.code); }
      else if (String(ex.retour || '') !== champs.retour) bouge = true;   // étape du retour (ex. retourné au vendeur → le sac revient)
      existants[c.code] = { h: champs.h, couleur, couleurManuelle: !!(ex && ex.couleurManuelle), statut,
        livreAt: champs.livreAt || (ex && ex.livreAt) || 0, avant: 'avant' in champs ? champs.avant : !!(ex && ex.avant), tel9: t9, ts: quand || 0,
        retour: champs.retour, recu: !!(ex && ex.recu) };
      if (!premier && ex && String(ex.statut || '').toUpperCase().replace(/_/g, '') !== k && FINAUX[k])
        changes.push({ code: c.code, k, couleur, ville: champs.ville, net: champs.montant - champs.frais, montant: champs.montant });
      writes.push({ update: { name: docColis_(c.code), fields: versChamps_(champs) }, updateMask: { fieldPaths: Object.keys(champs) } });
    });
    for (let i = 0; i < writes.length; i += 400) commit_(writes.slice(i, i + 400));

    // 3 bis) Colis supprimés dans SENDIT : un colis « en cours » absent de la liste est vérifié un par un ;
    // s'il n'existe plus (404), on le retire de l'app (le sac revient dans le stock) et la commande peut être renvoyée.
    const vus = {}; colis.forEach(c => { if (c && c.code) vus[c.code] = 1; });
    Object.keys(existants).forEach(code => {
      if (vus[code] || SENDIT_EN_COURS.indexOf(String(existants[code].statut || '').toUpperCase().replace(/_/g, '')) < 0) return;
      if (senditExiste_(code) !== false) return;
      commit_([{ delete: docColis_(code) }]);
      oublierColis_(code);
      delete existants[code]; bouge = true;
      Logger.log('Colis supprimé dans SENDIT, retiré de l’app : ' + code);
    });

    // 3 ter) Statut des commandes envoyées depuis l'app : Livré / Annulé suivent le colis SENDIT
    let noms = {};
    if (bouge || changes.length) {   // lit toutes les commandes : seulement quand un colis a bougé (quota Firestore)
      try { const r = statutsCommandes_(colis, premier ? null : codesBouges); majCommandes = r.maj; noms = r.noms; } catch (e) { Logger.log('Statut commandes : ' + e); }
    }
    try { notifierColis_(changes, noms); } catch (e) { Logger.log('Notif colis : ' + e); }

    // 4) Heure de la dernière synchro (affichée dans l'app)
    commit_([{ update: { name: 'projects/' + PROJECT + '/databases/(default)/documents/meta/sendit',
      fields: versChamps_({ derniereSynchro: Date.now(), colis: colis.length }) } }]);
    props.setProperty('sendit_init', '1');
    cacheEcrire_('colisB', existants);
    if (bouge) try { verifierStockBas_(Object.keys(existants).map(k => existants[k])); } catch (e) { Logger.log('Stock bas : ' + e); }
  } finally {
    lock.releaseLock();
  }
  // Statuts changés : on les écrit tout de suite dans la feuille
  if (majCommandes) { FORCER_APP = true; try { synchroniser(); } finally { FORCER_APP = false; } }
  try { catalogue_(false); } catch (e) { Logger.log('Catalogue : ' + e); }   // produits Shopify (toutes les 10 min)
}

/**
 * Commande liée à un colis (senditCode) : colis livré → « Livré », annulé/refusé → « Annulé ».
 * On n'applique chaque statut SENDIT qu'une fois (champ senditStatut) : si on corrige la commande
 * à la main dans l'app, elle n'est pas écrasée à chaque passage.
 */
function statutsCommandes_(colis, codes) {
  const parCode = {};
  colis.forEach(c => { if (c && c.code) parCode[c.code] = String(c.status || '').toUpperCase().replace(/_/g, ''); });
  const VERS = { DELIVERED: 'Livré', CANCELED: 'Annulé', REJECTED: 'Annulé' };
  const writes = [], noms = {};
  // Documents à examiner : toutes les commandes (1re fois) ou seulement celles des colis qui ont bougé
  const docs = [];
  if (codes) {
    for (let i = 0; i < codes.length; i += 30) {
      const res = appel_('post', BASE + ':runQuery', { structuredQuery: {
        from: [{ collectionId: 'orders' }],
        where: { fieldFilter: { field: { fieldPath: 'senditCode' }, op: 'IN',
          value: { arrayValue: { values: codes.slice(i, i + 30).map(c => ({ stringValue: c })) } } } }
      } });
      res.filter(x => x.document).forEach(x => docs.push(x.document));
    }
  } else {
    let page = '';
    do {
      const res = appel_('get', BASE + '/orders?pageSize=300&mask.fieldPaths=senditCode&mask.fieldPaths=senditStatut&mask.fieldPaths=statut&mask.fieldPaths=nom' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
      (res.documents || []).forEach(d => docs.push(d));
      page = res.nextPageToken || '';
    } while (page);
  }
  {
    docs.forEach(d => {
      const f = depuisChamps_(d.fields || {});
      if (f.senditCode && f.nom) noms[f.senditCode] = String(f.nom);
      const st = f.senditCode && parCode[f.senditCode];
      if (!st || st === f.senditStatut) return;
      const champs = { senditStatut: st };
      if (VERS[st] && f.statut !== VERS[st]) Object.assign(champs, { statut: VERS[st], appEdit: true, appEditAt: Date.now(), appEditBy: 'SENDIT' });
      writes.push({ update: { name: d.name, fields: versChamps_(champs) }, updateMask: { fieldPaths: Object.keys(champs) } });
      if (champs.statut) { Logger.log('Commande ' + f.senditCode + ' → ' + champs.statut); journaliser_('SENDIT', 'Statut commande', (f.nom || f.senditCode) + ' → ' + champs.statut + ' (colis ' + f.senditCode + ')'); }
    });
  }
  for (let i = 0; i < writes.length; i += 400) commit_(writes.slice(i, i + 400));
  // Page de suivi des clientes : le colis a bougé
  if (codes && suiviActif_()) {
    try {
      const l = {}, statuts = {};
      writes.forEach(w => { const d = docs.find(x => x.name === w.update.name); d.fields = Object.assign({}, d.fields, w.update.fields); });
      docs.forEach(d => l[d.name.split('/').pop()] = depuisChamps_(d.fields || {}));
      colis.forEach(c => { if (c && c.code) statuts[c.code] = c.status; });
      ecrireSuivis_(l, statuts);
    } catch (e) { Logger.log('Suivi : ' + e); }
  }
  return { maj: writes.some(w => w.updateMask.fieldPaths.indexOf('statut') >= 0), noms };
}

const FINAUX = { DELIVERED: 'livré', CANCELED: 'annulé', REJECTED: 'refusé' };
/** Notification « colis livré / annulé / refusé » (regroupée s'il y en a beaucoup d'un coup). */
function notifierColis_(changes, noms) {
  if (!changes.length || cfg_().notifColis === false) return;
  const dh = v => Math.round(v).toLocaleString('fr-FR') + ' DH';
  if (changes.length > 4) {
    const liv = changes.filter(c => c.k === 'DELIVERED'), ann = changes.filter(c => c.k !== 'DELIVERED');
    const corps = [liv.length ? liv.length + ' livré' + (liv.length > 1 ? 's' : '') + ' (+' + dh(liv.reduce((s, c) => s + c.net, 0)) + ')' : '',
                   ann.length ? ann.length + ' annulé' + (ann.length > 1 ? 's' : '') + '/refusé' + (ann.length > 1 ? 's' : '') : ''].filter(Boolean).join(' · ');
    envoyerNotif_('📦 SENDIT : ' + changes.length + ' colis mis à jour', corps);
    return;
  }
  changes.forEach(c => {
    const qui = noms[c.code] || c.code;
    const detail = [c.couleur ? 'Sac ' + c.couleur : '', c.ville].filter(Boolean).join(' · ');
    if (c.k === 'DELIVERED') envoyerNotif_('✅ Colis livré', qui + (detail ? ' — ' + detail : '') + ' · +' + dh(c.net));
    else envoyerNotif_('❌ Colis ' + FINAUX[c.k], qui + (detail ? ' — ' + detail : '') + ' · le sac revient en stock');
  });
}

const SENDIT_EN_COURS = ['PENDING', 'TOPREPARE', 'NEWDESTINATION', 'TOPICKUP', 'PICKEDUP', 'WAREHOUSE', 'TRANSIT', 'DISTRIBUTED', 'UNREACHABLE', 'POSTPONED', 'DELIVERING'];
/** true = le colis existe, false = supprimé (404), null = impossible de savoir. */
function senditExiste_(code) {
  try {
    const r = UrlFetchApp.fetch(SENDIT + '/deliveries/' + encodeURIComponent(code), {
      headers: { Authorization: 'Bearer ' + senditJeton_(), Accept: 'application/json' }, muteHttpExceptions: true
    });
    if (r.getResponseCode() === 404) return false;
    return r.getResponseCode() < 300 ? true : null;
  } catch (e) { return null; }
}
/** Retire le code SENDIT de la commande liée : on pourra la reconfirmer pour recréer un colis. */
function oublierColis_(code) {
  const res = appel_('post', BASE + ':runQuery', { structuredQuery: {
    from: [{ collectionId: 'orders' }],
    where: { fieldFilter: { field: { fieldPath: 'senditCode' }, op: 'EQUAL', value: { stringValue: code } } }
  } });
  const writes = res.filter(x => x.document).map(x => ({
    update: { name: x.document.name, fields: versChamps_({ senditCode: '', senditVille: '', senditAt: 0, senditPar: '' }) },
    updateMask: { fieldPaths: ['senditCode', 'senditVille', 'senditAt', 'senditPar'] }
  }));
  commit_(writes);
}
/* ---------------- Commandes ajoutées / modifiées depuis l'application ---------------- */
function champsCommande_(c) {
  const tel = String(c.tel || '').replace(/\D/g, '').slice(-9);
  const brut = String(c.prix == null ? '' : c.prix).trim(), prix = Number(brut.replace(',', '.'));
  const f = {
    nom: String(c.nom || '').trim().slice(0, 100), tel, ville: String(c.ville || '').trim().slice(0, 80),
    adresse: String(c.adresse || '').trim().slice(0, 250), couleur: String(c.couleur || '').trim().slice(0, 40),
    prix: isFinite(prix) && prix >= 0 ? prix : 0,
    qte: Math.min(20, Math.max(1, parseInt(c.qte, 10) || 1))
  };
  if (!f.nom) return { erreur: 'Écrivez le nom du client.' };
  if (tel.length !== 9) return { erreur: 'Téléphone invalide.' };
  if (brut === '' || !isFinite(prix) || prix < 0) return { erreur: 'Écrivez le prix (0 si déjà payée).' };
  return { f };
}
/** Écrit les champs dans une ligne de la feuille (téléphone en texte pour garder le 0). */
function ecrireLigne_(sh, COL, ligne, f) {
  const set = (k, v) => { if (COL[k]) sh.getRange(ligne, COL[k]).setValue(v); };
  set('nom', f.nom);
  if (COL.tel) sh.getRange(ligne, COL.tel).setNumberFormat('@').setValue('0' + f.tel);
  if (f.ville) ajouterVille_(f.ville);
  set('ville', f.ville); set('adresse', f.adresse); set('prix', f.prix);
  if (COL.qte) set('qte', f.qte > 1 ? f.qte : '');
  // « Tote · Beige » : modèle et couleur dans leurs colonnes (si la colonne « Modèle » existe)
  const i = f.couleur.indexOf(SEP_MODELE);
  if (COL.modele && i > 0) { set('modele', f.couleur.slice(0, i)); set('couleur', f.couleur.slice(i + SEP_MODELE.length)); }
  else { if (COL.modele) set('modele', ''); set('couleur', f.couleur); }
}
/** Nouvelle commande (Instagram, WhatsApp…) : une ligne de plus dans « Commandes », comme celles de Shopify. */
function ajouterCommande_(corps) {
  const r = champsCommande_(corps); if (r.erreur) return { ok: false, erreur: r.erreur };
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  let id = '';
  try {
    const sh = SpreadsheetApp.getActive().getSheetByName(SHEET), COL = colonnes_(sh);
    const ligne = sh.getLastRow() + 1, w = sh.getLastColumn();
    if (ligne > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 1);
    if (ligne > 2) {   // même mise en forme, listes et formules (boutons « Envoyer »…) que la ligne du dessus
      const avant = sh.getRange(ligne - 1, 1, 1, w), neuve = sh.getRange(ligne, 1, 1, w);
      avant.copyTo(neuve, SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
      avant.copyTo(neuve, SpreadsheetApp.CopyPasteType.PASTE_DATA_VALIDATION, false);
      const formules = avant.getFormulasR1C1()[0];
      formules.forEach((fo, i) => { if (fo) sh.getRange(ligne, i + 1).setFormulaR1C1(fo); });
    }
    ecrireLigne_(sh, COL, ligne, r.f);
    sh.getRange(ligne, COL.statut).setValue('Nouveau');
    sh.getRange(ligne, COL.date).setNumberFormat('@').setValue(Utilities.formatDate(new Date(), 'Africa/Casablanca', 'yyyy-MM-dd HH:mm:ss'));
    SpreadsheetApp.flush();
    const row = lireLignes_(sh, COL).find(x => x.ligne === ligne);   // attribue aussi l'« ID app »
    id = row ? row.id : '';
  } finally { lock.releaseLock(); }
  FORCER_APP = true; synchroniser();   // la commande apparaît tout de suite dans l'app
  return { ok: true, id };
}
/** Modifier une commande : la feuille, et le colis SENDIT s'il existe déjà. */
function modifierCommande_(corps) {
  const id = String(corps.id || '');
  if (!/^[\w-]{6,40}$/.test(id)) return { ok: false, erreur: 'Commande inconnue' };
  const r = champsCommande_(corps); if (r.erreur) return { ok: false, erreur: r.erreur };
  const f = r.f;
  const o = depuisChamps_((appel_('get', BASE + '/orders/' + id).fields) || {});
  let villeSendit = '';
  if (o.senditCode) {
    // 1) SENDIT d'abord : si SENDIT refuse (colis déjà ramassé…), on ne change rien
    const cur = senditGet_('/deliveries/' + encodeURIComponent(o.senditCode)).data || {};
    const districtId = Number(corps.district_id) || (cur.district && Number(cur.district.id)) || 0;
    if (!districtId) return { ok: false, erreur: 'Choisissez la ville dans la liste SENDIT.' };
    const payload = {
      district_id: districtId, name: f.nom, amount: f.prix, address: f.adresse || cur.address || '',
      phone: '0' + f.tel, comment: String(cur.comment || '').slice(0, 250), reference: cur.reference || 'GUVAE',
      allow_try: Number(cur.allow_try) ? 1 : 0, allow_open: Number(cur.allow_open) ? 1 : 0,
      products: f.couleur ? (f.qte > 1 ? f.qte + ' × ' : '') + f.couleur : String(cur.products || '')
    };
    const res = UrlFetchApp.fetch(SENDIT + '/deliveries/' + encodeURIComponent(o.senditCode), {
      method: 'put', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + senditJeton_(), Accept: 'application/json' }, payload: JSON.stringify(payload)
    });
    let j = {}; try { j = JSON.parse(res.getContentText() || '{}'); } catch (e) {}
    if (res.getResponseCode() >= 300 || !j.success) {
      Logger.log('SENDIT modification ' + res.getResponseCode() + ' : ' + res.getContentText().slice(0, 500));
      const msg = (j && (j.message || (j.errors && JSON.stringify(j.errors)))) || ('Erreur ' + res.getResponseCode());
      return { ok: false, erreur: 'SENDIT refuse la modification : ' + String(msg).slice(0, 160) };
    }
    villeSendit = String(corps.ville_sendit || '');
    if (villeSendit) commit_([{ update: { name: docName_(id), fields: versChamps_({ senditVille: villeSendit }) }, updateMask: { fieldPaths: ['senditVille'] } }]);
  }
  // 2) La feuille
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = SpreadsheetApp.getActive().getSheetByName(SHEET), COL = colonnes_(sh);
    const row = lireLignes_(sh, COL).find(x => x.id === id);
    if (!row) return { ok: false, erreur: 'Commande introuvable dans la feuille.' };
    ecrireLigne_(sh, COL, row.ligne, f);
    SpreadsheetApp.flush();
  } finally { lock.releaseLock(); }
  FORCER_APP = true; synchroniser();
  return { ok: true, sendit: !!o.senditCode };
}

/**
 * Commande passée à Annulé, Pas de réponse ou Livré (livrée par nous) : si son colis SENDIT n'a pas encore
 * été remis à SENDIT (en attente / à préparer), on le supprime chez SENDIT → le sac revient au stock
 * (ou, pour Livré, il compte comme vendu à la main). Un colis déjà ramassé n'est jamais touché.
 */
const SENDIT_SUPPRIMABLES = ['PENDING', 'TOPREPARE'];
function retirerColis_(corps, u) {
  const id = String(corps.id || '');
  if (!/^[\w-]{6,40}$/.test(id)) return { ok: false, erreur: 'Commande inconnue' };
  let o = {};
  try { o = depuisChamps_((appel_('get', BASE + '/orders/' + id).fields) || {}); } catch (e) { return { ok: false, erreur: 'Commande introuvable' }; }
  const code = o.senditCode;
  if (!code) return { ok: true, rien: true };
  let st = '';
  try { st = String((senditGet_('/deliveries/' + encodeURIComponent(code)).data || {}).status || ''); }
  catch (e) { if (!/ 404 /.test(String(e))) return { ok: false, erreur: 'SENDIT ne répond pas, réessayez plus tard.' }; st = 'ABSENT'; }
  const k = st.toUpperCase().replace(/_/g, '');
  if (k !== 'ABSENT' && SENDIT_SUPPRIMABLES.indexOf(k) < 0) return { ok: true, garde: true, code, statut: libelleSendit_(st) };
  if (k !== 'ABSENT') {
    const r = UrlFetchApp.fetch(SENDIT + '/deliveries/' + encodeURIComponent(code), {
      method: 'delete', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + senditJeton_(), Accept: 'application/json' }
    });
    const rc = r.getResponseCode();
    if (rc >= 300 && rc !== 404) {
      Logger.log('SENDIT retrait ' + rc + ' : ' + r.getContentText().slice(0, 300));
      let j = {}; try { j = JSON.parse(r.getContentText() || '{}'); } catch (e) {}
      return { ok: false, erreur: 'SENDIT refuse de supprimer le colis ' + code + ' : ' + String((j && j.message) || ('erreur ' + rc)).slice(0, 140) };
    }
  }
  try { commit_([{ delete: docColis_(code) }]); } catch (e) {}
  oublierColis_(code);
  if (corps.livre) commit_([{ update: { name: docName_(id), fields: versChamps_({ livraison: 'main' }) }, updateMask: { fieldPaths: ['livraison'] } }]);
  cacheVider_('colisB');
  const qui = u && u.email ? String(u.email).split('@')[0].replace(/^./, c => c.toUpperCase()) : 'Script';
  journaliser_(qui, 'Colis retiré de SENDIT', code + ' · ' + (o.nom || '') + ' · ' + (corps.livre ? 'livrée à la main' : String(corps.statut || '')).slice(0, 40));
  try { verifierStockBas_(); } catch (e) { Logger.log('Stock : ' + e); }
  return { ok: true, supprime: true, code };
}

/** Supprime une commande : colis SENDIT (s'il existe), ligne de la feuille, puis l'application. */
function supprimerCommande_(corps, u) {
  const id = String(corps.id || '');
  if (!/^[\w-]{6,40}$/.test(id)) return { ok: false, erreur: 'Commande inconnue' };
  let o = {};
  try { o = depuisChamps_((appel_('get', BASE + '/orders/' + id).fields) || {}); } catch (e) { /* déjà absente de l'app */ }
  // 1) SENDIT d'abord : s'il refuse (colis déjà ramassé…), on ne supprime rien
  if (o.senditCode) {
    const r = UrlFetchApp.fetch(SENDIT + '/deliveries/' + encodeURIComponent(o.senditCode), {
      method: 'delete', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + senditJeton_(), Accept: 'application/json' }
    });
    const code = r.getResponseCode();
    if (code >= 300 && code !== 404) {
      let j = {}; try { j = JSON.parse(r.getContentText() || '{}'); } catch (e) {}
      Logger.log('SENDIT suppression ' + code + ' : ' + r.getContentText().slice(0, 300));
      return { ok: false, erreur: 'SENDIT refuse de supprimer le colis ' + o.senditCode + ' : ' + String((j && j.message) || ('erreur ' + code)).slice(0, 140) };
    }
    try { commit_([{ delete: docColis_(o.senditCode) }]); } catch (e) {}
    cacheVider_('colisB');
  }
  // 2) La ligne de la feuille
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = SpreadsheetApp.getActive().getSheetByName(SHEET), COL = colonnes_(sh);
    const row = lireLignes_(sh, COL).find(x => x.id === id);
    if (row) {
      // Copie de la ligne entière dans la corbeille (valeurs + formules) pour pouvoir la restaurer
      const rg = sh.getRange(row.ligne, 1, 1, sh.getLastColumn());
      const vals = rg.getValues()[0].map(v => v instanceof Date ? { d: v.getTime() } : v);
      const qui = u && u.email ? String(u.email).split('@')[0].replace(/^./, c => c.toUpperCase()) : '';
      commit_([{ update: { name: 'projects/' + PROJECT + '/databases/(default)/documents/corbeille/cmd_' + id,
        fields: versChamps_({ type: 'commande', orderId: id, ts: Date.now(), user: qui, uid: 'script',
          titre: [row.nom || o.nom || 'Commande', row.couleur, row.prix ? row.prix + ' DH' : ''].filter(Boolean).join(' · ').slice(0, 200),
          colis: o.senditCode || '', ligne: JSON.stringify(vals), formules: JSON.stringify(rg.getFormulasR1C1()[0]),
          extra: JSON.stringify({ livraison: o.livraison || '', livrerLe: o.livrerLe || '' }) }) } }]);
      sh.deleteRow(row.ligne);
    }
    // 3) L'application
    commit_([{ delete: docName_(id) }]);
    oublierSuivis_([id]);
    cacheVider_('orders');
    PropertiesService.getScriptProperties().deleteProperty('hash');
  } finally { lock.releaseLock(); }
  try { verifierStockBas_(); } catch (e) {}
  return { ok: true };
}

/** Remet une commande supprimée (depuis la corbeille) : même ligne, même ID, même statut. Le colis SENDIT n'est pas recréé. */
function restaurerCommande_(corps) {
  const cid = String(corps.id || '');
  if (!/^cmd_[\w-]{6,40}$/.test(cid)) return { ok: false, erreur: 'Élément inconnu' };
  const nom = 'projects/' + PROJECT + '/databases/(default)/documents/corbeille/' + cid;
  let f = {};
  try { f = depuisChamps_((appel_('get', BASE + '/corbeille/' + cid).fields) || {}); } catch (e) { return { ok: false, erreur: 'Déjà restaurée' }; }
  const vals = JSON.parse(f.ligne || '[]'), forms = JSON.parse(f.formules || '[]');
  if (!vals.length) return { ok: false, erreur: 'Copie vide' };
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = SpreadsheetApp.getActive().getSheetByName(SHEET);
    const ligne = sh.getLastRow() + 1, w = Math.max(sh.getLastColumn(), vals.length);
    if (ligne > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 1);
    if (ligne > 2) {   // même mise en forme et listes que la ligne du dessus
      const avant = sh.getRange(ligne - 1, 1, 1, w), neuve = sh.getRange(ligne, 1, 1, w);
      avant.copyTo(neuve, SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
      avant.copyTo(neuve, SpreadsheetApp.CopyPasteType.PASTE_DATA_VALIDATION, false);
    }
    sh.getRange(ligne, 1, 1, vals.length).setValues([vals.map((v, i) => forms[i] ? '' : (v && typeof v === 'object' && v.d ? new Date(v.d) : v))]);
    forms.forEach((fo, i) => { if (fo) sh.getRange(ligne, i + 1).setFormulaR1C1(fo); });
    SpreadsheetApp.flush();
    cacheVider_('orders');
    PropertiesService.getScriptProperties().deleteProperty('hash');
  } finally { lock.releaseLock(); }
  FORCER_APP = true; synchroniser();   // la commande revient dans l'app (même ID) et le stock est recalculé
  const id = String(f.orderId || ''), extra = JSON.parse(f.extra || '{}');
  if (id && (extra.livraison || extra.livrerLe)) {
    try { commit_([{ update: { name: docName_(id), fields: versChamps_({ livraison: extra.livraison || '', livrerLe: extra.livrerLe || '' }) },
      updateMask: { fieldPaths: ['livraison', 'livrerLe'] } }]); } catch (e) { Logger.log('Restauration : ' + e); }
  }
  commit_([{ delete: nom }]);
  try { journaliser_('Script', 'Commande restaurée', String(f.titre || id)); } catch (e) {}
  return { ok: true, id };
}

const docColis_ = code => 'projects/' + PROJECT + '/databases/(default)/documents/colis/' + encodeURIComponent(code);
function listerColis_() {
  const enCache = cacheLire_('colisB');
  if (enCache) return enCache;
  const out = {};
  let page = '';
  do {
    const res = appel_('get', BASE + '/colis?pageSize=300&mask.fieldPaths=h&mask.fieldPaths=couleur&mask.fieldPaths=couleurManuelle&mask.fieldPaths=statut&mask.fieldPaths=livreAt&mask.fieldPaths=avant&mask.fieldPaths=tel9&mask.fieldPaths=ts&mask.fieldPaths=retour&mask.fieldPaths=recu' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    (res.documents || []).forEach(d => {
      const f = depuisChamps_(d.fields || {});
      out[decodeURIComponent(d.name.split('/').pop())] = { h: f.h, couleur: f.couleur || '', couleurManuelle: !!f.couleurManuelle, statut: f.statut || '', livreAt: Number(f.livreAt) || 0, avant: !!f.avant, tel9: f.tel9 || '', ts: Number(f.ts) || 0, retour: f.retour || '', recu: !!f.recu };
    });
    page = res.nextPageToken || '';
  } while (page);
  return out;
}
function dateSendit_(s) {
  if (!s) return 0;
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
  const d = new Date(s); return isNaN(d) ? 0 : d.getTime();
}

/** Diagnostic : résumé des colis par statut et par couleur (sans données clients). */
function resumeColis() {
  const out = {}, sansCouleur = {};
  let page = '', n = 0, avant = 0;
  do {
    const res = appel_('get', BASE + '/colis?pageSize=300&mask.fieldPaths=statut&mask.fieldPaths=couleur&mask.fieldPaths=avant' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    (res.documents || []).forEach(d => {
      const f = depuisChamps_(d.fields || {}); n++; if (f.avant) avant++;
      const k = (f.couleur || '(sans couleur)') + ' / ' + f.statut;
      out[k] = (out[k] || 0) + 1;
      if (!f.couleur) sansCouleur[f.statut] = (sansCouleur[f.statut] || 0) + 1;
    });
    page = res.nextPageToken || '';
  } while (page);
  Logger.log('Colis : ' + n + ' (dont ' + avant + ' livrés avant le comptage)');
  Object.keys(out).sort().forEach(k => Logger.log(k + ' : ' + out[k]));
  Logger.log('Sans couleur : ' + JSON.stringify(sansCouleur));
}

// SENDIT renvoie parfois les codes sans « _ » (ex. TOPICKUP au lieu de TO_PICKUP)
function libelleSendit_(s) {
  const k = String(s || '').toUpperCase().replace(/_/g, '');
  const hit = Object.keys(SENDIT_LIBELLES).find(x => x.replace(/_/g, '') === k);
  return hit ? SENDIT_LIBELLES[hit] : String(s || '');
}

/* ---------------- Villes SENDIT (pour choisir la ville à la confirmation) ---------------- */
/** Télécharge la liste des villes/quartiers SENDIT et la met dans l'app (meta/villes). */
function chargerVilles() {
  const pickup = Number(PropertiesService.getScriptProperties().getProperty('SENDIT_PICKUP') || 46);   // 46 = Casablanca
  const liste = [];
  for (let page = 1; page <= 300; page++) {
    const res = senditGet_('/districts?page=' + page + '&pickup-district=' + pickup);
    const lot = res.data || [];
    lot.forEach(d => { if (d && d.id) liste.push([Number(d.id), String(d.name || d.ville || ''), String(d.ville || ''), Number(d.price) || 0]); });
    if (!lot.length || page >= (res.last_page || 1)) break;
  }
  commit_([{ update: { name: 'projects/' + PROJECT + '/databases/(default)/documents/meta/villes',
    fields: versChamps_({ liste: JSON.stringify(liste), total: liste.length, maj: Date.now() }) } }]);
  Logger.log('Villes SENDIT : ' + liste.length);
}

/* ---------------- Villes dans la feuille ----------------
 * La colonne « Ville » de « Commandes » n'accepte que les noms de l'onglet « Villes ».
 * Une ville SENDIT qui n'y est pas encore (« Casablanca - Riad Oulfa »…) y est ajoutée avant d'être écrite,
 * sinon la feuille la refuse. */
function ajouterVille_(nom) {
  nom = String(nom || '').trim();
  if (!nom || nom === '-') return;
  const ss = SpreadsheetApp.getActive(), v = ss.getSheetByName('Villes');
  if (!v) return;
  const n = v.getLastRow();
  const cle = x => sansAccent_(x).replace(/\s+/g, ' ');
  if (n && v.getRange(1, 1, n, 1).getDisplayValues().some(r => cle(r[0]) === cle(nom))) return;
  v.getRange(n + 1, 1).setValue(nom);
  // La règle de la colonne « Ville » doit couvrir la nouvelle ligne de l'onglet « Villes »
  const sh = ss.getSheetByName(SHEET), COL = colonnes_(sh);
  if (!COL.ville) return;
  const cel = sh.getRange(2, COL.ville), regle = cel.getDataValidation();
  if (!regle || regle.getCriteriaType() !== SpreadsheetApp.DataValidationCriteria.VALUE_IN_RANGE) return;
  const src = regle.getCriteriaValues()[0];
  if (!src || src.getSheet().getName() !== 'Villes' || src.getLastRow() >= n + 1) return;
  const nouvelle = regle.copy().requireValueInRange(v.getRange('A1:A'), regle.getCriteriaValues()[1] !== false).build();
  const plage = sh.getRange(2, COL.ville, sh.getMaxRows() - 1, 1);
  plage.setDataValidations(plage.getDataValidations().map(r =>
    [r[0] && r[0].getCriteriaType() === SpreadsheetApp.DataValidationCriteria.VALUE_IN_RANGE ? nouvelle : r[0]]));
}

/** À lancer une fois : remplit la Ville des lignes « - » ou vides avec la ville du colis SENDIT. */
function corrigerVilles() {
  const sh = SpreadsheetApp.getActive().getSheetByName(SHEET), COL = colonnes_(sh);
  const villes = {}, parTel = {};
  let page = '';
  do {   // ville choisie dans l'app au moment de créer le colis
    const res = appel_('get', BASE + '/orders?pageSize=300&mask.fieldPaths=senditVille' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    (res.documents || []).forEach(d => { const f = depuisChamps_(d.fields || {}); if (f.senditVille) villes[d.name.split('/').pop()] = String(f.senditVille); });
    page = res.nextPageToken || '';
  } while (page);
  page = '';
  do {   // sinon : ville du colis chez SENDIT (même téléphone)
    const res = appel_('get', BASE + '/colis?pageSize=300&mask.fieldPaths=ville&mask.fieldPaths=tel9&mask.fieldPaths=ts' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    (res.documents || []).forEach(d => { const f = depuisChamps_(d.fields || {}); if (f.tel9 && f.ville) (parTel[f.tel9] = parTel[f.tel9] || []).push(f); });
    page = res.nextPageToken || '';
  } while (page);
  const brut = sh.getRange(1, COL.ville, sh.getLastRow(), 1).getDisplayValues();
  let faites = 0, restent = 0;
  lireLignes_(sh, COL).forEach(r => {
    const actuel = String(brut[r.ligne - 1][0]).trim();
    if (actuel && actuel !== '-') return;
    const t9 = String(r.tel).replace(/\D/g, '').slice(-9);
    const k = (parTel[t9] || []).filter(c => (Number(c.ts) || 0) >= r.ts - 864e5).sort((a, b) => a.ts - b.ts)[0];
    const ville = villes[r.id] || (k && k.ville) || '';
    if (!ville) { if (actuel === '-') restent++; return; }
    try { ajouterVille_(ville); sh.getRange(r.ligne, COL.ville).setValue(ville); faites++; }
    catch (e) { Logger.log('Ligne ' + r.ligne + ' : ' + e); restent++; }
  });
  Logger.log('Villes remplies : ' + faites + ' · sans ville trouvée : ' + restent);
  return { faites, restent };
}

/* ---------------- Création d'un colis SENDIT depuis l'app ---------------- */
function creerColis_(corps, u) {
  const id = String(corps.id || '');
  if (!/^[\w-]{6,40}$/.test(id)) return { ok: false, erreur: 'Commande inconnue' };
  const doc = appel_('get', BASE + '/orders/' + id);
  const o = depuisChamps_(doc.fields || {});
  if (o.senditCode) return { ok: true, code: o.senditCode, deja: true };          // jamais deux colis pour la même commande
  const districtId = Number(corps.district_id);
  if (!districtId) return { ok: false, erreur: 'Choisissez la ville' };
  const tel = String(corps.phone || o.tel || '').replace(/\D/g, '').slice(-9);
  if (tel.length !== 9) return { ok: false, erreur: 'Téléphone invalide' };
  const montant = Number(corps.amount);
  const p = PropertiesService.getScriptProperties();
  const payload = {
    pickup_district_id: Number(p.getProperty('SENDIT_PICKUP') || 46),
    district_id: districtId,
    name: String(corps.name || o.nom || '').slice(0, 100),
    amount: String(corps.amount == null ? '' : corps.amount) !== '' && isFinite(montant) && montant >= 0 ? montant : (Number(o.prix) || 0),
    address: String(corps.address || o.adresse || '').slice(0, 250),
    phone: '0' + tel,
    comment: String(corps.comment || '').slice(0, 250),
    reference: 'GUVAE',
    allow_open: 1,
    allow_try: corps.allow_try === false ? 0 : 1,
    products_from_stock: 0,
    products: String(corps.products || ((String(o.couleur || '').indexOf(SEP_MODELE) > 0 ? (Number(o.qte) > 1 ? o.qte + ' × ' : '') : (Number(o.qte) > 1 ? o.qte + ' sacs ' : 'Sac ')) + (o.couleur || ''))).trim().slice(0, 120),
    option_exchange: 0
  };
  const r = UrlFetchApp.fetch(SENDIT + '/deliveries', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + senditJeton_(), Accept: 'application/json' },
    payload: JSON.stringify(payload)
  });
  let j = {}; try { j = JSON.parse(r.getContentText() || '{}'); } catch (e) {}
  const code = j && j.data && (j.data.code || (j.data.delivery && j.data.delivery.code));
  if (r.getResponseCode() >= 300 || !j.success || !code) {
    Logger.log('SENDIT création ' + r.getResponseCode() + ' : ' + r.getContentText().slice(0, 500));
    const msg = (j && (j.message || (j.errors && JSON.stringify(j.errors)))) || ('Erreur SENDIT ' + r.getResponseCode());
    return { ok: false, erreur: String(msg).slice(0, 200) };
  }
  const ville = String(corps.ville || '');
  commit_([{ update: { name: 'projects/' + PROJECT + '/databases/(default)/documents/orders/' + id,
    fields: versChamps_({ senditCode: code, senditVille: ville, senditAt: Date.now(), senditPar: String(u.email).split('@')[0] }) },
    updateMask: { fieldPaths: ['senditCode', 'senditVille', 'senditAt', 'senditPar'] } }]);
  suivre_([id], { statut: 'Confirmé' });   // le lien de suivi est prêt tout de suite (l'app confirme juste après)
  // Ville écrite aussi dans la feuille (colonne « Ville »)
  try {
    const sh = SpreadsheetApp.getActive().getSheetByName(SHEET), COL = colonnes_(sh);
    const row = lireLignes_(sh, COL).find(x => x.id === id);
    if (row && COL.ville && ville) { ajouterVille_(ville); sh.getRange(row.ligne, COL.ville).setValue(ville); }
  } catch (e) { Logger.log('Ville feuille : ' + e); }
  return { ok: true, code };
}
