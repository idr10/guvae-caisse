// Configuration Firebase (Console Firebase → Paramètres du projet → Vos applications → Web)
// Ces valeurs ne sont pas secrètes : la sécurité est assurée par les règles Firestore.
export const firebaseConfig = {
  apiKey: "AIzaSyDhLMbiFQ9OT58rVOhniWSu_robn2Gn2C0",
  authDomain: "guvae-caisse.firebaseapp.com",
  projectId: "guvae-caisse",
  storageBucket: "guvae-caisse.firebasestorage.app",
  messagingSenderId: "433780496850",
  appId: "1:433780496850:web:48445f210f0edfe4ed100b"
};

// Les utilisateurs se connectent avec leur nom : "oussama" → oussama@guvae.app
export const EMAIL_DOMAIN = "guvae.app";

// Script Google Sheets déployé en « Web app » : l'app l'appelle pour que la feuille soit mise à jour tout de suite
// Clé publique « Web Push » (Firebase → Paramètres → Cloud Messaging → Certificats Web Push)
export const VAPID_KEY = "BNFODyb_B_lxMkp5nITKowAJmo1WSHAepqy3_fvQlbrOxJv_Zu8Vbi2v9EJtJVWKiQhMe1IftIvjfAg_ybb1grk";

export const SYNC_URL = "https://script.google.com/macros/s/AKfycbymtep2-LgyrVlBslqGWIvGCaS-Wx4ibEEYQ1ijywv4jeDNO7oli-ArjyAhxposjruaZg/exec";
