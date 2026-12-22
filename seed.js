/* Optional: create the starter rooms once, so the app is not empty.
   Run it from the project folder after `npm i firebase`:
       node seed.js <your-uid>
   Your uid is printed in the browser console after you sign in, or you
   can find it in Firebase console → Authentication → Users. */
import { initializeApp } from "firebase/app";
import { getFirestore, doc, setDoc } from "firebase/firestore";
import { firebaseConfig } from "./public/firebase-config.js";

const owner = process.argv[2];
if (!owner){ console.error("Pass your uid: node seed.js <uid>"); process.exit(1); }

const fs = getFirestore(initializeApp(firebaseConfig));
const t = Date.now();
const rows = [
  ["campus",    { kind: "space", name: "Campus", at: t, by: owner }],
  ["build",     { kind: "space", name: "Build",  at: t, by: owner }],
  ["general",   { kind: "room", name: "general",  topic: "Anything without its own room yet", space: "campus", at: t, by: owner }],
  ["ds-doubts", { kind: "room", name: "ds-doubts", topic: "Stuck on a tutorial sheet? Ask here", space: "campus", at: t, by: owner }],
  ["linknest",  { kind: "room", name: "linknest",  topic: "Building this app", space: "build", at: t, by: owner }]
];
for (const [id, body] of rows){ await setDoc(doc(fs, "space/" + id), body); console.log("wrote", id); }
process.exit(0);
