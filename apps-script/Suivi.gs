/**
 * Guvae — page de suivi pour les clientes (guvae.com/pages/suivi?c=CODE)
 *
 * Chaque commande confirmée a une fiche publique dans Firestore : suivi/CODE.
 * La fiche contient seulement : étape, alerte, couleur, ville, date de mise à jour.
 * Jamais de nom, de téléphone, d'adresse, de montant ni de code SENDIT.
 *
 * Le code vient d'une clé secrète + l'identifiant de la commande : impossible à deviner,
 * et toujours le même pour une commande (même restaurée depuis la corbeille).
 *
 * Rien ne se passe tant que activerSuivi() n'a pas été lancé une fois.
 */

const docSuivi_ = code => 'projects/' + PROJECT + '/databases/(default)/documents/suivi/' + code;
const suiviActif_ = () => PropertiesService.getScriptProperties().getProperty('suiviActif') === '1';

function suiviCode_(id) {
  const p = PropertiesService.getScriptProperties();
  let cle = p.getProperty('suiviCle');
  if (!cle) { cle = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('suiviCle', cle); }
  return Utilities.computeHmacSha256Signature(String(id), cle).map(b => ('0' + (b & 255).toString(16)).slice(-2)).join('').slice(0, 20);
}

// Statut SENDIT (sans « _ ») → étape affichée à la cliente
const SUIVI_ETAPES = { PENDING: 2, TOPREPARE: 2, NEWDESTINATION: 2, TOPICKUP: 2, PICKEDUP: 3, WAREHOUSE: 3, TRANSIT: 3, DISTRIBUTED: 3,
  DELIVERING: 4, UNREACHABLE: 4, POSTPONED: 4, DELIVERED: 5 };
/** Commande + statut de son colis → { etape, alerte } ; null = pas encore de suivi à montrer. */
function etapeSuivi_(o, statutColis) {
  const k = String(statutColis || '').toUpperCase().replace(/_/g, ''), st = String(o.statut || '');
  if (st !== 'Confirmé' && !o.suivi) return null;              // le lien naît à la confirmation
  if (st === 'Annulé') return { etape: 1, alerte: 'annulee' };
  if (st === 'Livré') return { etape: 5, alerte: '' };
  if (st === 'Pas de réponse') return { etape: 1, alerte: 'injoignable' };
  if (st !== 'Confirmé' || !o.senditCode) return { etape: 1, alerte: '' };
  // Colis annulé chez SENDIT mais commande remise à « Confirmé » à la main : on repart du début
  if (k === 'CANCELED' || k === 'REJECTED') return { etape: 1, alerte: '' };
  return { etape: SUIVI_ETAPES[k] || 2, alerte: k === 'UNREACHABLE' ? 'injoignable' : k === 'POSTPONED' ? 'reportee' : '' };
}

/** Nom montré à la cliente : « Charm · Unique » (produit sans couleur) → « Charm ». */
const articleSuivi_ = c => String(c || '').split(SEP_MODELE).filter(x => x.trim() && x.trim() !== 'Unique').join(SEP_MODELE);

/** Lit plusieurs documents d'un coup → { identifiant: champs }. */
function lireDocs_(noms) {
  const out = {};
  for (let i = 0; i < noms.length; i += 100) {
    appel_('post', BASE + ':batchGet', { documents: noms.slice(i, i + 100) })
      .forEach(x => { if (x.found) out[x.found.name.split('/').pop()] = depuisChamps_(x.found.fields || {}); });
  }
  return out;
}

/** Met à jour les fiches publiques. commandes : { id: champs } ; statuts : { code SENDIT: statut } (lus si absents). */
function ecrireSuivis_(commandes, statuts) {
  const ids = Object.keys(commandes);
  if (!statuts) {
    const codes = ids.filter(id => commandes[id].statut === 'Confirmé' && commandes[id].senditCode).map(id => docColis_(commandes[id].senditCode));
    const colis = codes.length ? lireDocs_(codes) : {};
    statuts = {}; Object.keys(colis).forEach(c => statuts[c] = colis[c].statut);
  }
  const writes = [];
  ids.forEach(id => {
    const o = commandes[id], e = etapeSuivi_(o, statuts[o.senditCode]);
    if (!e) return;
    const code = suiviCode_(id), fiche = { etape: e.etape, alerte: e.alerte, couleur: articleSuivi_(o.couleur), ville: String(o.senditVille || o.ville || '') };
    const h = md5_(JSON.stringify(fiche));
    if (o.suivi === code && o.suiviH === h) return;
    fiche.maj = Date.now();
    writes.push({ update: { name: docSuivi_(code), fields: versChamps_(fiche) } });
    writes.push({ update: { name: docName_(id), fields: versChamps_({ suivi: code, suiviH: h }) }, updateMask: { fieldPaths: ['suivi', 'suiviH'] }, currentDocument: { exists: true } });
  });
  for (let i = 0; i < writes.length; i += 400) commit_(writes.slice(i, i + 400));
  return writes.length / 2;
}

/** Commandes changées (identifiants) → fiches à jour. Une erreur ici ne bloque jamais la synchro. */
function suivre_(ids, forcer) {
  if (!ids.length || !suiviActif_()) return;
  try {
    const l = lireDocs_(ids.map(docName_));
    if (forcer) Object.keys(l).forEach(id => Object.assign(l[id], forcer));
    ecrireSuivis_(l);
  } catch (e) { Logger.log('Suivi : ' + e); }
}
function oublierSuivis_(ids) {
  if (!ids.length || !suiviActif_()) return;
  try { for (let i = 0; i < ids.length; i += 400) commit_(ids.slice(i, i + 400).map(id => ({ delete: docSuivi_(suiviCode_(id)) }))); }
  catch (e) { Logger.log('Suivi : ' + e); }
}

/* ---------------- À lancer à la main ---------------- */
/** Fiches de test pour la page (données inventées, une par cas). */
function creerTestsSuivi() {
  const cas = { 'test-confirmee': [1, ''], 'test-preparation': [2, ''], 'test-transporteur': [3, ''], 'test-livraison': [4, ''], 'test-livree': [5, ''],
    'test-injoignable': [4, 'injoignable'], 'test-reportee': [4, 'reportee'], 'test-annulee': [1, 'annulee'] };
  commit_(Object.keys(cas).map(c => ({ update: { name: docSuivi_(c), fields: versChamps_({ etape: cas[c][0], alerte: cas[c][1], couleur: 'Beige', ville: 'Casablanca', maj: Date.now() }) } })));
  Logger.log('Fiches de test : ' + Object.keys(cas).join(', '));
}
/** Une seule fois, quand la page est en ligne : active le suivi et prépare les commandes déjà confirmées. */
function activerSuivi() {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    PropertiesService.getScriptProperties().setProperty('suiviActif', '1');
    const res = appel_('post', BASE + ':runQuery', { structuredQuery: { from: [{ collectionId: 'orders' }],
      where: { fieldFilter: { field: { fieldPath: 'statut' }, op: 'EQUAL', value: { stringValue: 'Confirmé' } } } } });
    const l = {};
    res.filter(x => x.document).forEach(x => l[x.document.name.split('/').pop()] = depuisChamps_(x.document.fields || {}));
    Logger.log('Suivi activé · ' + ecrireSuivis_(l) + ' commandes confirmées préparées.');
  } finally { lock.releaseLock(); }
}
/** Pour arrêter : les liens déjà envoyés gardent leur dernier état. */
function arreterSuivi() { PropertiesService.getScriptProperties().deleteProperty('suiviActif'); Logger.log('Suivi arrêté.'); }
