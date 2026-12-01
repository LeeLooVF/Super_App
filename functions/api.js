// functions/api.js
const PUBLIC_R2_URL = "https://pub-06317316428d44fe94ff17808d4763df.r2.dev";
const DELETE_PASSCODE = "Matthieu";
const DELETED_STATIC_KEY = "__system__/deleted_static_files.json";
const USERS_KEY = "__system__/users.json";

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const bucket = env.MY_BUCKET;
  if (!bucket) {
    return new Response(
      JSON.stringify({ ok: false, error: "Binding R2 MY_BUCKET non configuré." }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  async function listAllObjects(prefix = "") {
    let allObjects = [];
    let cursor = undefined;
    do {
      const listed = await bucket.list({
        prefix: prefix || undefined,
        cursor,
        include: ["customMetadata", "httpMetadata"]
      });
      allObjects = allObjects.concat(listed.objects || []);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    return allObjects;
  }

  async function getDeletedStaticFiles() {
    try {
      const obj = await bucket.get(DELETED_STATIC_KEY);
      if (!obj) return [];
      const text = await obj.text();
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  async function getUsersList() {
    try {
      const obj = await bucket.get(USERS_KEY);
      if (!obj) return [];
      const parsed = JSON.parse(await obj.text());
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  async function hashPassword(password, salt) {
    const data = new TextEncoder().encode(`${salt}:${password}`);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
  }

  try {
    // 1. LISTER TOUS LES FICHIERS, DOSSIERS ET LA LISTE NOIRE GITHUB SUR R2 (GET /api)
    if (request.method === "GET") {
      const folder = url.searchParams.get("folder") || "";
      const [objects, deletedStaticFiles] = await Promise.all([
        listAllObjects(folder ? `${folder}/` : ""),
        getDeletedStaticFiles()
      ]);

      const files = objects
        .filter(obj => !obj.key.endsWith("_thumb.png") && !obj.key.endsWith("_thumb.webp") && !obj.key.startsWith("__system__/"))
        .map(obj => {
          const meta = obj.customMetadata || {};
          const encodedKey = obj.key.split("/").map(encodeURIComponent).join("/");
          const encodedThumb = meta.thumbKey
            ? meta.thumbKey.split("/").map(encodeURIComponent).join("/")
            : encodedKey;

          return {
            key: obj.key,
            thumbKey: meta.thumbKey || "",
            label: meta.label || obj.key.split("/").pop(),
            fileName: meta.fileName || obj.key.split("/").pop(),
            fileType: meta.fileType || "IMAGE",
            folder: meta.folder || obj.key.split("/")[0],
            subFolder: meta.subFolder || "Général",
            uploaded: new Date(obj.uploaded).getTime(),
            url: `${PUBLIC_R2_URL}/${encodedKey}`,
            thumbUrl: `${PUBLIC_R2_URL}/${encodedThumb}`
          };
        })
        .sort((a, b) => b.uploaded - a.uploaded);

      return new Response(JSON.stringify({ ok: true, files, deletedStaticFiles }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // 2. ACTIONS POST (EXTRACTION IA GEMINI, DOSSIERS, UPLOAD R2, MODIFICATIONS PROTÉGÉES PAR CODE)
    if (request.method === "POST") {
      const body = await request.json();

      // AUTHENTIFICATION : CRÉATION DE COMPTE (SANS E-MAIL)
      if (body.action === "register_user") {
        const fullName = (body.fullName || "").trim();
        const storeCode = (body.storeCode || "").trim();
        const password = body.password || "";

        if (!fullName || !password) {
          return new Response(
            JSON.stringify({ ok: false, error: "Veuillez remplir tous les champs." }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        if (!/^\d{5}$/.test(storeCode)) {
          return new Response(
            JSON.stringify({ ok: false, error: "Le code magasin doit contenir exactement 5 chiffres." }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        if (password.length < 4) {
          return new Response(
            JSON.stringify({ ok: false, error: "Le mot de passe doit contenir au moins 4 caractères." }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const users = await getUsersList();
        if (users.some(u => (u.fullName || "").trim().toLowerCase() === fullName.toLowerCase() && (u.storeCode || "") === storeCode)) {
          return new Response(
            JSON.stringify({ ok: false, error: "Un compte existe déjà avec ce nom et ce code magasin." }),
            { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const salt = crypto.randomUUID();
        const passwordHash = await hashPassword(password, salt);
        const now = Date.now();
        const newUser = {
          id: crypto.randomUUID(),
          fullName,
          storeCode,
          salt,
          passwordHash,
          createdAt: now,
          lastLoginAt: now
        };
        users.push(newUser);
        await bucket.put(USERS_KEY, JSON.stringify(users), {
          httpMetadata: { contentType: "application/json" }
        });

        return new Response(
          JSON.stringify({ ok: true, user: { fullName, storeCode } }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // AUTHENTIFICATION : CONNEXION (NOM ET PRÉNOM + CODE MAGASIN + MOT DE PASSE)
      if (body.action === "login_user") {
        const fullName = (body.fullName || "").trim().toLowerCase();
        const storeCode = (body.storeCode || "").trim();
        const password = body.password || "";

        if (!fullName || !storeCode || !password) {
          return new Response(
            JSON.stringify({ ok: false, error: "Veuillez saisir votre nom, votre code magasin et votre mot de passe." }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const users = await getUsersList();
        const found = users.find(u => (u.fullName || "").trim().toLowerCase() === fullName && (u.storeCode || "") === storeCode);
        if (!found) {
          return new Response(
            JSON.stringify({ ok: false, error: "Identifiants ou mot de passe incorrects." }),
            { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const hash = await hashPassword(password, found.salt);
        if (hash !== found.passwordHash) {
          return new Response(
            JSON.stringify({ ok: false, error: "Identifiants ou mot de passe incorrects." }),
            { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        found.lastLoginAt = Date.now();
        await bucket.put(USERS_KEY, JSON.stringify(users), {
          httpMetadata: { contentType: "application/json" }
        });

        return new Response(
          JSON.stringify({
            ok: true,
            user: { fullName: found.fullName, storeCode: found.storeCode }
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // ADMIN : LISTER LES UTILISATEURS INSCRITS (PROTÉGÉ PAR CODE)
      if (body.action === "list_users") {
        if ((body.code || "").trim().toLowerCase() !== DELETE_PASSCODE.toLowerCase()) {
          return new Response(
            JSON.stringify({ ok: false, error: "Mot de passe administrateur incorrect." }),
            { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        const users = await getUsersList();
        const safeUsers = users
          .map(u => ({
            id: u.id,
            fullName: u.fullName || "Inconnu",
            storeCode: u.storeCode || "",
            createdAt: u.createdAt || 0,
            lastLoginAt: u.lastLoginAt || null
          }))
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

        return new Response(JSON.stringify({ ok: true, users: safeUsers }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      // ADMIN : SUPPRIMER UN UTILISATEUR (PROTÉGÉ PAR CODE)
      if (body.action === "delete_user") {
        if ((body.code || "").trim().toLowerCase() !== DELETE_PASSCODE.toLowerCase()) {
          return new Response(
            JSON.stringify({ ok: false, error: "Mot de passe administrateur incorrect." }),
            { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        const userId = (body.userId || "").trim();
        if (!userId) {
          return new Response(
            JSON.stringify({ ok: false, error: "Identifiant utilisateur manquant." }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        const users = await getUsersList();
        const filtered = users.filter(u => u.id !== userId);
        if (filtered.length === users.length) {
          return new Response(
            JSON.stringify({ ok: false, error: "Utilisateur introuvable." }),
            { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        await bucket.put(USERS_KEY, JSON.stringify(filtered), {
          httpMetadata: { contentType: "application/json" }
        });
        return new Response(JSON.stringify({ ok: true, remainingCount: filtered.length }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      // EXTRACTION VIA GEMINI VISION
      if (body.action === "extract_labels_gemini") {
        const apiKey = (body.apiKey || env.GEMINI_API_KEY || "").trim();
        if (!apiKey) {
          return new Response(
            JSON.stringify({ ok: false, error: "MISSING_API_KEY", message: "Clé GEMINI_API_KEY manquante." }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const dataUrl = body.imageDataUrl || "";
        const parts = dataUrl.split(",");
        const mimeType = (parts[0].match(/:(.*?);/) || [null, "image/jpeg"])[1];
        const base64Image = parts[1];

        const systemPrompt = `Tu es un expert en lecture d'étiquettes Super U. Il existe 2 formats possibles sur l'image :
1) Planche d'étiquettes bleues (grille 3x7).
2) Planche d'étiquettes grand format "Etiq-25" (3 à 4 bandes horizontales par page) avec :
   - Titre du produit en haut à gauche en gras (ex: "CALEND.AVENT OURS LINDT 170G").
   - Très gros prix dans un cadre arrondi à droite (ex: "10,99 €") -> c'est le prix principal (mets-le dans promoMainPrice s'il y a un prix barré, sinon dans oldPrice).
   - Juste à gauche du gros cadre, un prix barré d'un trait oblique (ex: "11,55 €") -> s'il est présent, mets-le dans oldPrice (il n'y a pas toujours de prix barré).
   - En bas à gauche : "Prix kg 64,65 €" (baseUnitPrice = 64.65, unitType = "kg") et "cont: 0,170 kg" (contenanceText = "170 g").
   - Sous "Prix kg" : un code court à 7 chiffres à GAUCHE (ex: "7176992" -> IGNORE-LE, c'est le code interne) et un code à 13 chiffres à DROITE (ex: "4000539766145" -> c'est le gencode EAN-13 !).

Pour chaque étiquette, extrais :
- "productName" : Nom du produit en MAJUSCULES.
- "oldPrice" : Prix principal TTC (ou ancien prix barré s'il y a deux prix).
- "promoMainPrice" : Nouveau prix réduit s'il y a un prix barré, sinon null.
- "baseUnitPrice" : Prix au kilo, au litre ou à la pièce.
- "unitType" : "kg", "l" ou "pièce".
- "contenanceText" : Contenance lisible (ex: "170 g", "75 cl", "1,5 L", "1 pièce").
- "gencode" : Code-barres EAN-13 ou EAN-8 (en ignorant toujours les codes internes à 7 chiffres ou commençant par 00001 / 90527).
- "hasPromo" : true uniquement si une remise explicite (-34%, 2+1, 1+1...) est écrite sur l'étiquette.
- "promoDiscount" : Valeur courte de la remise (ex: "-34%", "2+1"), sinon "".
- "promoText" : Texte de la remise (ex: "DE REMISE|IMMÉDIATE"), sinon "".
- "promoPresetKey" : "remise_imm", "2_plus_1", "1_plus_1", "2eme_50" ou "".

Ignore toujours l'encadré d'en-tête "Fichier portable / Etiq-25 / X étiquettes".`;

        const geminiPayload = {
          contents: [
            {
              parts: [
                { text: systemPrompt },
                { inline_data: { mime_type: mimeType, data: base64Image } }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              properties: {
                labels: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: {
                      productName: { type: "STRING" },
                      oldPrice: { type: "NUMBER" },
                      promoMainPrice: { type: "NUMBER", nullable: true },
                      baseUnitPrice: { type: "NUMBER" },
                      unitType: { type: "STRING" },
                      contenanceText: { type: "STRING" },
                      gencode: { type: "STRING" },
                      hasPromo: { type: "BOOLEAN" },
                      promoDiscount: { type: "STRING" },
                      promoText: { type: "STRING" },
                      promoPresetKey: { type: "STRING" }
                    },
                    required: ["productName", "oldPrice", "baseUnitPrice", "unitType", "contenanceText", "gencode", "hasPromo"]
                  }
                }
              },
              required: ["labels"]
            }
          }
        };

        let modelsToTry = ["gemini-3.8-flash", "gemini-flash-latest"];
        try {
          const listRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
            { headers: { "x-goog-api-key": apiKey } }
          );
          if (listRes.ok) {
            const listData = await listRes.json();
            const availableFlash = (listData.models || [])
              .filter(m => (m.supportedGenerationMethods || []).includes("generateContent"))
              .map(m => m.name.replace(/^models\//, ""))
              .filter(name => /gemini.*flash/i.test(name) && !/2\.0|2\.5|1\.5|embedding|imagen|veo|tts|audio/i.test(name));
            if (availableFlash.length > 0) {
              modelsToTry = [availableFlash[0], "gemini-3.8-flash"];
            }
          }
        } catch (e) {}

        let geminiJson = null;
        let lastErr = "Erreur API Gemini";

        for (const modelName of [...new Set(modelsToTry)].slice(0, 2)) {
          const geminiRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey
              },
              body: JSON.stringify(geminiPayload)
            }
          );

          const textResp = await geminiRes.text();
          let data = null;
          try {
            data = JSON.parse(textResp);
          } catch (e) {
            lastErr = `Erreur réseau (${geminiRes.status})`;
            continue;
          }

          if (geminiRes.ok && data?.candidates?.[0]?.content?.parts?.[0]?.text) {
            geminiJson = data;
            break;
          } else {
            lastErr = data?.error?.message || `Erreur HTTP ${geminiRes.status}`;
          }
        }

        if (!geminiJson) {
          return new Response(
            JSON.stringify({ ok: false, error: lastErr }),
            { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const rawText = geminiJson.candidates?.[0]?.content?.parts?.[0]?.text || '{"labels":[]}';
        const parsedData = JSON.parse(rawText);

        return new Response(JSON.stringify({ ok: true, labels: parsedData.labels || [] }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      // A. Création d'un dossier ou sous-dossier
      if (body.action === "create_folder") {
        const safeFolder = body.folder || "ready_deposited";
        const safeSub = (body.subFolder || "Nouveau_Dossier")
          .split("/")
          .map(part => part.trim())
          .filter(Boolean)
          .join("/");

        const markerKey = `${safeFolder}/__folder__${Date.now()}_${safeSub.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
        await bucket.put(markerKey, new Uint8Array(0), {
          customMetadata: {
            label: safeSub,
            fileName: ".folder",
            fileType: "FOLDER",
            folder: safeFolder,
            subFolder: safeSub
          }
        });
        return new Response(JSON.stringify({ ok: true, subFolder: safeSub }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      // B. Masquer une image GitHub ("Images Gauche" / "Images A4" / "Fonds") sur R2 (PROTÉGÉ PAR CODE)
      if (body.action === "hide_static_file") {
        if (body.code !== DELETE_PASSCODE) {
          return new Response(
            JSON.stringify({ ok: false, error: "Code de suppression incorrect." }),
            { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        const currentList = await getDeletedStaticFiles();
        if (body.filePath && !currentList.includes(body.filePath)) {
          currentList.push(body.filePath);
          await bucket.put(DELETED_STATIC_KEY, JSON.stringify(currentList), {
            httpMetadata: { contentType: "application/json" }
          });
        }
        return new Response(JSON.stringify({ ok: true, deletedStaticFiles: currentList }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      // C. Renommer et/ou déplacer un fichier vers un autre dossier/sous-dossier (PROTÉGÉ PAR CODE)
      if (body.action === "update_file_meta") {
        if (body.code !== DELETE_PASSCODE) {
          return new Response(
            JSON.stringify({ ok: false, error: "Code incorrect." }),
            { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        const existingObj = await bucket.get(body.key);
        if (!existingObj) {
          return new Response(
            JSON.stringify({ ok: false, error: "Fichier introuvable sur R2." }),
            { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const oldMeta = existingObj.customMetadata || {};
        const newLabel = (body.newLabel || oldMeta.label || "").trim();
        const newSubFolder = (body.newSubFolder || oldMeta.subFolder || "Général")
          .split("/")
          .map(p => p.trim())
          .filter(Boolean)
          .join("/");
        const newFolder = body.newFolder || oldMeta.folder || body.key.split("/")[0];

        const dataBuffer = await existingObj.arrayBuffer();
        await bucket.put(body.key, dataBuffer, {
          httpMetadata: existingObj.httpMetadata,
          customMetadata: {
            ...oldMeta,
            label: newLabel,
            folder: newFolder,
            subFolder: newSubFolder
          }
        });

        return new Response(JSON.stringify({ ok: true }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      // D. Renommer ou déplacer un dossier / sous-dossier entier (PROTÉGÉ PAR CODE)
      if (body.action === "rename_folder") {
        if (body.code !== DELETE_PASSCODE) {
          return new Response(
            JSON.stringify({ ok: false, error: "Code incorrect." }),
            { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const targetFolder = body.folder || "ready_deposited";
        const oldSub = (body.oldSubFolder || "").trim();
        const newSub = (body.newSubFolder || "")
          .split("/")
          .map(p => p.trim())
          .filter(Boolean)
          .join("/");

        if (!oldSub || oldSub === "Général" || !newSub) {
          return new Response(
            JSON.stringify({ ok: false, error: "Chemin de dossier non valide." }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const allObjects = await listAllObjects();
        let updatedCount = 0;

        for (const item of allObjects) {
          const meta = item.customMetadata || {};
          const itemFolder = meta.folder || item.key.split("/")[0];
          const isMatchTab =
            itemFolder === targetFolder ||
            (targetFolder === "ready_deposited" && itemFolder === "ready_docs");
          const itemSub = meta.subFolder || "";

          if (isMatchTab && (itemSub === oldSub || itemSub.startsWith(oldSub + "/"))) {
            const updatedSub = newSub + itemSub.slice(oldSub.length);
            const fullObj = await bucket.get(item.key);
            if (fullObj) {
              const buf = await fullObj.arrayBuffer();
              await bucket.put(item.key, buf, {
                httpMetadata: fullObj.httpMetadata,
                customMetadata: {
                  ...meta,
                  label: meta.fileType === "FOLDER" ? updatedSub : (meta.label || ""),
                  folder: targetFolder,
                  subFolder: updatedSub
                }
              });
              updatedCount++;
            }
          }
        }

        return new Response(JSON.stringify({ ok: true, updatedCount, newSubFolder: newSub }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      // E. Upload standard d'un fichier sur R2
      const { folder, subFolder, label, fileName, fileType, dataUrl, previewDataUrl } = body;
      const safeFolder = folder || "left_4";
      const safeSubFolder = (subFolder || "Général")
        .split("/")
        .map(part => part.trim())
        .filter(Boolean)
        .join("/");

      const cleanFileName = (fileName || "fichier.webp").replace(/[^a-zA-Z0-9._-]/g, "_");
      const timestamp = Date.now();
      const mainKey = `${safeFolder}/${timestamp}_${cleanFileName}`;

      const decodeDataUrl = (dUrl) => {
        const parts = dUrl.split(",");
        const mime = (parts[0].match(/:(.*?);/) || [null, "application/octet-stream"])[1];
        const bstr = atob(parts[1]);
        const u8 = new Uint8Array(bstr.length);
        for (let i = 0; i < bstr.length; i++) u8[i] = bstr.charCodeAt(i);
        return { u8, mime };
      };

      let thumbKey = "";
      if (previewDataUrl && previewDataUrl !== dataUrl) {
        const thumbDecoded = decodeDataUrl(previewDataUrl);
        const thumbExt = thumbDecoded.mime.includes("webp") ? "webp" : "png";
        thumbKey = `${mainKey}_thumb.${thumbExt}`;
        await bucket.put(thumbKey, thumbDecoded.u8, {
          httpMetadata: { contentType: thumbDecoded.mime }
        });
      }

      const mainDecoded = decodeDataUrl(dataUrl);
      await bucket.put(mainKey, mainDecoded.u8, {
        httpMetadata: { contentType: mainDecoded.mime },
        customMetadata: {
          label: label || cleanFileName,
          fileName: fileName || cleanFileName,
          fileType: fileType || "IMAGE",
          folder: safeFolder,
          subFolder: safeSubFolder,
          thumbKey: thumbKey
        }
      });

      const encodedKey = mainKey.split("/").map(encodeURIComponent).join("/");
      const encodedThumb = thumbKey
        ? thumbKey.split("/").map(encodeURIComponent).join("/")
        : encodedKey;

      return new Response(JSON.stringify({
        ok: true,
        file: {
          key: mainKey,
          thumbKey: thumbKey,
          label: label || cleanFileName,
          fileName: fileName || cleanFileName,
          fileType: fileType || "IMAGE",
          folder: safeFolder,
          subFolder: safeSubFolder,
          uploaded: timestamp,
          url: `${PUBLIC_R2_URL}/${encodedKey}`,
          thumbUrl: `${PUBLIC_R2_URL}/${encodedThumb}`
        }
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // 3. SUPPRIMER UN FICHIER OU UN DOSSIER/SOUS-DOSSIER COMPLET (DELETE /api - PROTÉGÉ PAR CODE)
    if (request.method === "DELETE") {
      const code = url.searchParams.get("code") || "";
      if (code !== DELETE_PASSCODE) {
        return new Response(
          JSON.stringify({ ok: false, error: "Code de suppression incorrect." }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const action = url.searchParams.get("action") || "delete_file";

      if (action === "delete_folder") {
        const targetFolder = url.searchParams.get("folder") || "ready_deposited";
        const targetSubFolder = url.searchParams.get("subFolder") || "";

        if (!targetSubFolder || targetSubFolder === "Général") {
          return new Response(
            JSON.stringify({ ok: false, error: "Le dossier principal Général ne peut pas être supprimé." }),
            { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const allObjects = await listAllObjects();
        let deletedCount = 0;

        for (const obj of allObjects) {
          const meta = obj.customMetadata || {};
          const objFolder = meta.folder || obj.key.split("/")[0];
          const isMatchingTab =
            objFolder === targetFolder ||
            (targetFolder === "ready_deposited" && objFolder === "ready_docs");

          const objSub = meta.subFolder || "";
          const isInsideTargetSub =
            objSub === targetSubFolder || objSub.startsWith(targetSubFolder + "/");

          if (isMatchingTab && isInsideTargetSub) {
            await bucket.delete(obj.key);
            if (meta.thumbKey) {
              await bucket.delete(meta.thumbKey);
            }
            deletedCount++;
          }
        }

        return new Response(JSON.stringify({ ok: true, deletedCount }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const key = url.searchParams.get("key");
      const thumbKey = url.searchParams.get("thumbKey");
      if (key) await bucket.delete(key);
      if (thumbKey) await bucket.delete(thumbKey);

      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    return new Response(JSON.stringify({ ok: false, error: "Méthode non supportée" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
}
