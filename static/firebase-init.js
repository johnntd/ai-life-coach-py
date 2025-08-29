// /static/firebase-init.js
// Initializes Firebase v8 (global SDK loaded via <script> tags in index.html)

(function initFirebase() {
  if (!window.firebase) {
    console.warn('[firebase-init] Firebase SDK not loaded. Ensure firebase-app.js is included before this file.');
    return;
  }
  // Avoid double-initialization across hot reloads
  if (window.firebase.apps && window.firebase.apps.length) {
    return;
  }

  const firebaseConfig = {
    apiKey: "AIzaSyAJqZ04ON-lsX2_08ET6CMUAZzxvbHsUpc",
    authDomain: "ai-life-coach-694f9.firebaseapp.com",
    projectId: "ai-life-coach-694f9",
   // storageBucket: "ai-life-coach-694f9.firebasestorage.app",
    storageBucket: "ai-life-coach-694f9.appspot.com",
    messagingSenderId: "328321656985",
    appId: "1:328321656985:web:041c0d8585741cdcbdb008",
    measurementId: "G-K75Q06YF6X"
  };

  window.firebase.initializeApp(firebaseConfig);

  // Optional: ensure LOCAL persistence by default (auth.js also sets this defensively)
  try {
    window.firebase.auth().setPersistence(window.firebase.auth.Auth.Persistence.LOCAL);
  } catch (e) { /* noop */ }
})();
