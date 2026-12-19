/* Our Library – demo mode: a pretend server with sample posts, so you can try the app without any setup.
 * Nothing leaves the browser. Changes live only on this device and reset when you leave the demo. */
(function () {
  'use strict';
  const uid = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
  const daysAgo = (d) => new Date(Date.now() - d * 864e5).toISOString();

  // Covers are drawn as small SVG pictures (no images are downloaded in the demo).
  const ART = {
    noodles: ['#c2412b', '#8f2a1c', '#f5d27a'], pasta: ['#3f6f4a', '#27482f', '#f3e1b0'], fish: ['#2c5d77', '#183c50', '#e9a27f'],
    soup: ['#d9822b', '#9a4f16', '#f2b38a'], dumplings: ['#6b4f3a', '#3e2c20', '#f1e3c6'], steak: ['#4a3a2c', '#2a2019', '#8a3b26'],
    cafe: ['#7b5a43', '#4b3426', '#e9d9c2'], ai: ['#2f3e66', '#1b2440', '#9fb4ff'], sofa: ['#cfc2b2', '#a89580', '#c9a27a'], bike: ['#4b7a5a', '#2c4a36', '#f2e6c9'],
  };
  function cover(key) {
    const c = ART[key] || ART.pasta;
    const plate = key === 'ai'
      ? `<rect x="70" y="95" width="260" height="170" rx="18" fill="#0f1530"/><rect x="92" y="122" width="150" height="14" rx="7" fill="${c[2]}"/><rect x="92" y="150" width="210" height="10" rx="5" fill="#46548a"/><rect x="92" y="172" width="180" height="10" rx="5" fill="#46548a"/><rect x="92" y="194" width="196" height="10" rx="5" fill="#46548a"/>`
      : key === 'sofa'
        ? `<rect x="60" y="190" width="280" height="80" rx="20" fill="${c[2]}"/><rect x="80" y="150" width="240" height="70" rx="18" fill="#d8b892"/><rect x="70" y="268" width="14" height="30" fill="#6b5442"/><rect x="316" y="268" width="14" height="30" fill="#6b5442"/>`
        : key === 'bike'
          ? `<circle cx="125" cy="235" r="55" fill="none" stroke="${c[2]}" stroke-width="10"/><circle cx="275" cy="235" r="55" fill="none" stroke="${c[2]}" stroke-width="10"/><path d="M125 235l60-80h70l20 80M185 155l40 80h50" fill="none" stroke="${c[2]}" stroke-width="10" stroke-linejoin="round"/>`
          : key === 'cafe'
            ? `<ellipse cx="200" cy="270" rx="120" ry="22" fill="#00000033"/><path d="M120 150h160l-18 110a20 20 0 0 1-20 16h-84a20 20 0 0 1-20-16z" fill="${c[2]}"/><path d="M280 175a32 32 0 1 1 0 60" fill="none" stroke="${c[2]}" stroke-width="12"/><ellipse cx="200" cy="152" rx="80" ry="12" fill="#5a3b25"/>`
            : `<ellipse cx="200" cy="215" rx="140" ry="120" fill="#00000033"/><circle cx="200" cy="200" r="125" fill="#f8f6f2"/><circle cx="200" cy="200" r="88" fill="${c[2]}"/><circle cx="170" cy="180" r="16" fill="#ffffff55"/>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c[0]}"/><stop offset="1" stop-color="${c[1]}"/></linearGradient></defs><rect width="400" height="400" fill="url(#g)"/>${plate}</svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function seed() {
    const folders = [];
    let pos = 0;
    const F = (name, parent, icon) => { const f = { id: uid(), name, parent_id: parent ? parent.id : null, icon: icon || null, position: parent ? null : ++pos }; folders.push(f); return f; };
    const rec = F('Cooking', null, 'cook');
    const austrian = F('Austrian & Alpine', rec), ital = F('Italian & Mediterranean', rec), asian = F('Asian', rec), curries = F('Curries & Noodles', rec);
    const fish = F('Seafood & Fish', rec); F('Meat & Poultry', rec); const salads = F('Salads & Veg', rec); F('Snacks & Sides', rec); const sweets = F('Baking & Sweets', rec);
    F('Sichuan', asian); F('Japanese', asian);
    const travel = F('Travel & Places', null, 'travel'); const arg = F('Argentina', travel); const vie = F('Vienna', travel);
    const events = F('Events', null, 'events');
    const ai = F('AI & Tech', null, 'ai'); const home = F('Home & Interior', null, 'home');
    const sport = F('Sport & Outdoors', null, 'sport'); const bike = F('Cycling', sport); F('Hiking', sport); F('Training', sport);
    F('Work & Business', null, 'work');
    const culture = F('Culture', null, 'culture'); F('Music', culture); F('Art & Film', culture);
    F('Style & Grooming', null, 'style');
    const chef = (o) => Object.assign({ refinement: 'solide', difficulty: 'mittel', active_time: null, course: 'Hauptgang', upgrades: [], local_seasonal: [], in_season_now: true, season_note: '', prep_ahead: [], storage_safety: [], leftovers: [], warnings: [], pairing: null }, o);
    const ig = (code) => ({ source: 'instagram', ig_code: code, url: 'https://www.instagram.com/reel/' + code + '/' });
    const items = [
      Object.assign(ig('DEMO1'), { id: uid(), folder_id: curries.id, auto_filed: true, title: 'Chili-Knoblauch-Nudeln', author: 'noodlelab', cover_path: 'demo:noodles', content_type: 'recipe', status: 'ready', created_at: daysAgo(1),
        summary: '15-Minuten-Nudeln mit selbstgemachtem Chiliöl – scharf, knusprig, schnell.', tags: ['nudeln', 'scharf', 'schnell', 'hauptgang'],
        recipe: { servings: '2', total_time: '15 Min.', complete: true, notes: null, ingredients: [
          { quantity: '200 g', item: 'Weizennudeln', group: null }, { quantity: '4', item: 'Knoblauchzehen, fein gehackt', group: null }, { quantity: '2 EL', item: 'Chiliflocken', group: 'Chiliöl' },
          { quantity: '80 ml', item: 'neutrales Öl', group: 'Chiliöl' }, { quantity: '2 EL', item: 'Sojasauce', group: null }, { quantity: '1 EL', item: 'Chinkiang-Essig', group: null }, { quantity: '2', item: 'Frühlingszwiebeln', group: null }],
          steps: ['Nudeln nach Packungsangabe kochen.', 'Öl auf 180 °C erhitzen und über Knoblauch und Chiliflocken gießen.', 'Sojasauce und Essig einrühren.', 'Nudeln abgießen, mit dem Chiliöl vermengen, Frühlingszwiebeln darüber.'] },
        chef: chef({ verdict: 'Schnell und ehrlich gut. Mit hausgemachtem Chiliöl wird daraus ein Gericht, das man Gästen gern hinstellt.', refinement: 'raffiniert', difficulty: 'einfach', active_time: '15 Min.',
          upgrades: ['Ein Löffel geröstetes Sesampaste in die Sauce – macht sie runder.', 'Mit einem 7-Minuten-Ei servieren.'],
          local_seasonal: [{ ingredient: 'Frühlingszwiebeln', suggestion: 'Im Winter Lauch aus dem Marchfeld, fein geschnitten und kurz angeröstet.' }],
          season_note: 'Ganzjährig, im Winter besonders gut.', prep_ahead: [{ what: 'Chiliöl', when: 'bis 2 Wochen vorher', how: 'im Glas, kühl und dunkel' }], pairing: 'Grüner Veltliner Federspiel, Wachau' }) }),
      Object.assign(ig('DEMO2'), { id: uid(), folder_id: austrian.id, auto_filed: true, title: 'Kärntner Kasnudeln', author: 'oma_kocht', cover_path: 'demo:dumplings', content_type: 'recipe', status: 'ready', created_at: daysAgo(3),
        summary: 'Klassische Kasnudeln mit Topfen-Erdäpfel-Fülle, Minze und Kerbel, mit gebräunter Butter.', tags: ['kärnten', 'topfen', 'teigtaschen', 'hauptgang'],
        recipe: { servings: '4', total_time: '1 Std. 30 Min.', complete: true, notes: null, ingredients: [
          { quantity: '300 g', item: 'Weizenmehl', group: 'Teig' }, { quantity: '1', item: 'Ei', group: 'Teig' }, { quantity: '120 ml', item: 'lauwarmes Wasser', group: 'Teig' },
          { quantity: '250 g', item: 'Bröseltopfen', group: 'Fülle' }, { quantity: '300 g', item: 'mehlige Erdäpfel, gekocht', group: 'Fülle' }, { quantity: '1 TL', item: 'Nudelminze, gehackt', group: 'Fülle' },
          { quantity: '1 TL', item: 'Kerbel', group: 'Fülle' }, { quantity: '80 g', item: 'Butter', group: null }],
          steps: ['Teig kneten und 30 Minuten rasten lassen.', 'Erdäpfel pressen, mit Topfen und Kräutern zur Fülle mischen.', 'Teig dünn ausrollen, Kreise ausstechen, füllen und krendeln.', 'In Salzwasser ziehen lassen, bis sie aufsteigen.', 'Mit brauner Butter servieren.'] },
        chef: chef({ verdict: 'Ein Klassiker, der vom Krendeln lebt. Aufwendig, aber hervorragend vorzubereiten.', refinement: 'solide', difficulty: 'aufwendig', active_time: '60 Min.',
          upgrades: ['Braune Butter mit ein paar Salbeiblättern aufschäumen.', 'Etwas geriebener Kärntner Almkäse über die fertigen Nudeln.'],
          local_seasonal: [{ ingredient: 'Bröseltopfen', suggestion: 'Vom Karmelitermarkt, trockener und aromatischer als Supermarkt-Topfen.' }],
          season_note: 'Ganzjährig, Nudelminze frisch im Sommer, getrocknet im Winter.', prep_ahead: [{ what: 'Kasnudeln roh', when: 'bis 1 Monat vorher', how: 'einzeln auf dem Blech einfrieren, dann in Säcke' }],
          leftovers: ['Am nächsten Tag in Butter goldbraun braten.'], pairing: 'Weißburgunder aus der Südsteiermark' }) }),
      Object.assign(ig('DEMO3'), { id: uid(), folder_id: fish.id, auto_filed: true, title: 'Wolfsbarsch in Salzkruste', author: 'mare_kitchen', cover_path: 'demo:fish', content_type: 'recipe', status: 'ready', created_at: daysAgo(6),
        summary: 'Ganzer Wolfsbarsch in Kräuter-Salzkruste, saftig und mit Show-Effekt beim Aufbrechen.', tags: ['fisch', 'gäste', 'ofen', 'hauptgang'],
        recipe: { servings: '2', total_time: '45 Min.', complete: true, notes: null, ingredients: [
          { quantity: '1 (ca. 800 g)', item: 'Wolfsbarsch, ausgenommen', group: null }, { quantity: '1 kg', item: 'grobes Meersalz', group: null }, { quantity: '2', item: 'Eiweiß', group: null },
          { quantity: '1 Bund', item: 'Thymian und Rosmarin', group: null }, { quantity: '1', item: 'Zitrone', group: null }],
          steps: ['Ofen auf 200 °C vorheizen.', 'Salz mit Eiweiß und Kräutern mischen.', 'Fisch mit Zitrone und Kräutern füllen, in die Salzmasse betten und bedecken.', '30 Minuten backen, Kruste am Tisch aufbrechen.'] },
        chef: chef({ verdict: 'Raffiniert und fast narrensicher – der Fisch gart im eigenen Saft.', refinement: 'raffiniert', difficulty: 'mittel', active_time: '15 Min.',
          upgrades: ['Dazu eine Beurre blanc mit Kapern.'], local_seasonal: [{ ingredient: 'Wolfsbarsch', suggestion: 'Regional: Saibling aus Kärntner Zucht – gleiches Prinzip, 20 Minuten.' }],
          season_note: 'Ganzjährig.', prep_ahead: [{ what: 'Salzkruste', when: 'am Vortag', how: 'abgedeckt im Kühlschrank' }], warnings: ['Kerntemperatur 55–58 °C – nicht länger backen.'], pairing: 'Sauvignon Blanc, Südsteiermark' }) }),
      Object.assign(ig('DEMO4'), { id: uid(), folder_id: salads.id, auto_filed: true, title: 'Geröstete Karotten-Tomaten-Suppe', author: 'veggie.vienna', cover_path: 'demo:soup', content_type: 'recipe', status: 'ready', created_at: daysAgo(9),
        summary: 'Samtige Suppe aus im Ofen gerösteten Karotten und Tomaten mit Ingwer und Kokos.', tags: ['suppe', 'karotten', 'tomaten', 'vegetarisch', 'suppe'],
        recipe: { servings: '4', total_time: '50 Min.', complete: true, notes: null, ingredients: [
          { quantity: '600 g', item: 'Karotten', group: null }, { quantity: '400 g', item: 'Tomaten', group: null }, { quantity: '1', item: 'Zwiebel', group: null },
          { quantity: '20 g', item: 'Ingwer', group: null }, { quantity: '200 ml', item: 'Kokosmilch', group: null }, { quantity: '600 ml', item: 'Gemüsefond', group: null }],
          steps: ['Gemüse grob schneiden und bei 220 °C 30 Minuten rösten.', 'Mit Ingwer, Fond und Kokosmilch aufkochen.', 'Fein pürieren und abschmecken.'] },
        chef: chef({ verdict: 'Solide Basis. Das Rösten bringt die Tiefe – nicht weglassen.', difficulty: 'einfach', course: 'Suppe', active_time: '15 Min.',
          upgrades: ['Mit Kürbiskernöl aus der Steiermark und gerösteten Kernen servieren.'], local_seasonal: [{ ingredient: 'Tomaten', suggestion: 'Im Winter gute Dosentomaten (San Marzano) statt blasser Frischware.' }],
          in_season_now: false, season_note: 'Karotten jetzt top, frische Tomaten erst ab Juli.', prep_ahead: [{ what: 'Suppe', when: 'bis 3 Tage vorher', how: 'im Kühlschrank, einfrierbar' }], pairing: 'Gelber Muskateller' }) }),
      Object.assign(ig('DEMO5'), { id: uid(), folder_id: arg.id, auto_filed: true, title: '5 Parrillas in Buenos Aires', author: 'eatba', cover_path: 'demo:steak', content_type: 'places', status: 'ready', created_at: daysAgo(12),
        summary: 'Fünf Steakhäuser, die Einheimische lieben – vom Klassiker bis zum Geheimtipp.', tags: ['buenos aires', 'steak', 'restaurant'],
        places: [{ name: 'Don Julio', city: 'Buenos Aires', area: 'Palermo', kind: 'Parrilla', note: 'Bife de chorizo, früh reservieren.' },
          { name: 'El Preferido de Palermo', city: 'Buenos Aires', area: 'Palermo', kind: 'Bodegón', note: 'Tortilla und Milanesa.' },
          { name: 'La Carnicería', city: 'Buenos Aires', area: 'Palermo Hollywood', kind: 'Parrilla', note: 'Kleine Karte, viel Rauch.' },
          { name: 'El Pobre Luis', city: 'Buenos Aires', area: 'Belgrano', kind: 'Parrilla', note: 'Uruguayisch, entspannt.' },
          { name: 'Parrilla Peña', city: 'Buenos Aires', area: 'Recoleta', kind: 'Parrilla', note: 'Günstig, gute Provoleta.' }], tips: ['Abendessen erst ab 21 Uhr – vorher ist es leer.'] }),
      Object.assign(ig('DEMO6'), { id: uid(), folder_id: vie.id, auto_filed: true, title: 'Kaffeehäuser in Wien abseits der Touristen', author: 'wienliebe', cover_path: 'demo:cafe', content_type: 'places', status: 'ready', created_at: daysAgo(15),
        summary: 'Vier ruhige Kaffeehäuser mit echtem Wiener Flair.', tags: ['wien', 'kaffee', 'frühstück'],
        places: [{ name: 'Café Jelinek', city: 'Wien', area: '6. Bezirk', kind: 'Kaffeehaus', note: 'Plüsch und Ruhe.' }, { name: 'Café Ritter', city: 'Wien', area: 'Ottakring', kind: 'Kaffeehaus', note: 'Billard und Melange.' },
          { name: 'Café Kriemhild', city: 'Wien', area: '15. Bezirk', kind: 'Kaffeehaus', note: 'Ohne Schnickschnack.' }], tips: [] }),
      { id: uid(), source: 'web', ig_code: null, url: 'https://example.com/ai-research-tips', folder_id: ai.id, auto_filed: true, title: '3 Wege, AI fürs Recherchieren zu nutzen', author: 'example.com', cover_path: 'demo:ai', content_type: 'tips', status: 'ready', created_at: daysAgo(20),
        summary: 'Praktische Tipps, wie man mit AI-Assistenten schneller und genauer recherchiert.', tags: ['ai', 'recherche', 'produktivität'],
        tips: ['Immer nach Quellen fragen und zwei davon selbst öffnen.', 'Erst die Frage schärfen lassen, dann recherchieren.', 'Lange Dokumente zuerst zusammenfassen lassen, dann gezielt nachfragen.'] },
      Object.assign(ig('DEMO7'), { id: uid(), folder_id: home.id, auto_filed: true, title: 'Kleines Wohnzimmer größer wirken lassen', author: 'raumidee', cover_path: 'demo:sofa', content_type: 'tips', status: 'ready', created_at: daysAgo(25),
        summary: 'Fünf Tricks mit Licht, Spiegeln und niedrigen Möbeln.', tags: ['wohnzimmer', 'licht', 'interior'],
        tips: ['Vorhänge knapp unter der Decke aufhängen.', 'Ein großer Teppich statt mehrerer kleiner.', 'Indirektes Licht in drei Höhen.'] }),
      Object.assign(ig('DEMO10'), { id: uid(), folder_id: sweets.id, auto_filed: true, title: 'Kaiserschmarrn mit Zwetschkenröster', author: 'oma_kocht', cover_path: 'demo:soup', content_type: 'recipe', status: 'ready', created_at: daysAgo(4),
        summary: 'Fluffiger Kaiserschmarrn aus der Pfanne, karamellisiert, mit Zwetschkenröster.', tags: ['süßspeise', 'österreich', 'dessert'],
        recipe: { servings: '2', total_time: '30 Min.', complete: true, notes: null, ingredients: [
          { quantity: '4', item: 'Eier, getrennt', group: null }, { quantity: '120 g', item: 'Mehl', group: null }, { quantity: '250 ml', item: 'Milch', group: null },
          { quantity: '2 EL', item: 'Zucker', group: null }, { quantity: '40 g', item: 'Butter', group: null }, { quantity: '1 Glas', item: 'Zwetschkenröster', group: null }],
          steps: ['Dotter, Mehl und Milch glatt rühren.', 'Eiklar mit Zucker steif schlagen und unterheben.', 'In Butter anbacken, wenden, zerreißen.', 'Mit Zucker karamellisieren und mit Röster servieren.'] },
        chef: chef({ verdict: 'Ein Klassiker, der vom luftigen Teig lebt. Schnell gemacht und immer ein Erfolg.', refinement: 'solide', difficulty: 'einfach', active_time: '20 Min.', course: 'Dessert',
          upgrades: ['Ein Schuss Rum in die Rosinen.', 'Mit Staubzucker erst ganz am Ende bestreuen.'], season_note: 'Ganzjährig; Zwetschken frisch von August bis Oktober.', pairing: 'Ein Glas Ruster Ausbruch' }) }),
      Object.assign(ig('DEMO8'), { id: uid(), folder_id: bike.id, auto_filed: true, title: 'Rennradrunde rund um die Koralpe', author: 'kaernten.bike', cover_path: 'demo:bike', content_type: 'places', status: 'ready', created_at: daysAgo(30),
        summary: '95 km, 1.600 Höhenmeter, mit Einkehr auf der Weinebene.', tags: ['rennrad', 'koralpe', 'kärnten'],
        places: [{ name: 'Weinebene', city: 'Koralpe', area: 'Kärnten/Steiermark', kind: 'Pass', note: 'Einkehr im Alpengasthof.' }], tips: ['Im Uhrzeigersinn fahren – die Abfahrt ist schöner.'] }),
      Object.assign(ig('DEMO11'), { id: uid(), folder_id: events.id, auto_filed: true, title: 'Ramen-Pop-up im Hinterhof', author: 'noodlelab', cover_path: 'demo:noodles', content_type: 'event', status: 'ready', created_at: daysAgo(2),
        summary: 'Eine Nacht Tonkotsu-Ramen vom Gastkoch, nur 60 Schüsseln – first come, first served.', tags: ['food'],
        event: { name: 'Ramen-Pop-up im Hinterhof', kind: 'food', starts: nextWeekday(6, '18:00'), ends: null, date_text: 'Samstag ab 18 Uhr', venue: 'Hinterhof-Kantine', address: 'Neubaugasse 1, 1070 Wien', city: 'Wien', price: '16 € pro Schüssel', url: null, recurring: null, summary: 'Nur 60 Schüsseln – früh kommen.' } }),
      Object.assign(ig('DEMO12'), { id: uid(), folder_id: events.id, auto_filed: true, title: 'Disco-Nacht, nur Vinyl', author: 'keller.fuenfzehn', cover_path: 'demo:ai', content_type: 'event', status: 'ready', created_at: daysAgo(4),
        summary: 'Disco, Boogie und Italo bis 5 Uhr früh, nur Vinyl.', tags: ['club'],
        event: { name: 'Disco-Nacht, nur Vinyl', kind: 'club', starts: nextWeekday(5, '23:00'), ends: null, date_text: 'Freitag 23 Uhr', venue: 'Keller 15', address: null, city: 'Wien', price: '12 €', url: null, recurring: 'jeden ersten Freitag im Monat', summary: null } }),
      Object.assign(ig('DEMO13'), { id: uid(), folder_id: events.id, auto_filed: true, title: 'Jazz-Session in der Bar', author: 'jazz.am.eck', cover_path: 'demo:cafe', content_type: 'event', status: 'ready', created_at: daysAgo(10),
        summary: 'Offene Jam-Session, Eintritt frei.', tags: ['live_music'],
        event: { name: 'Jazz-Session in der Bar', kind: 'live_music', starts: dayPlus(9, '20:30'), ends: null, date_text: 'Donnerstag 20:30', venue: 'Bar am Eck', address: null, city: 'Wien', price: 'Eintritt frei', url: null, recurring: 'jeden Donnerstag', summary: null } }),
      Object.assign(ig('DEMO14'), { id: uid(), folder_id: events.id, auto_filed: true, title: 'Naturwein-Markt', author: 'weinmarkt', cover_path: 'demo:pasta', content_type: 'event', status: 'ready', created_at: daysAgo(20),
        summary: '30 Winzerinnen und Winzer, kleine Teller.', tags: ['market'],
        event: { name: 'Naturwein-Markt', kind: 'market', starts: dayPlus(-6, '14:00'), ends: null, date_text: 'Sonntag', venue: 'Markthalle', address: null, city: 'Wien', price: '25 €', url: null, recurring: null, summary: null } }),
      Object.assign(ig('DEMO9'), { id: uid(), folder_id: null, auto_filed: true, title: null, author: 'pastagram', cover_path: 'demo:pasta', status: 'waiting_ai', created_at: daysAgo(0),
        caption: 'Cacio e pepe like in Rome 🇮🇹 200g tonnarelli, 80g pecorino romano, 2 tsp black pepper…' }),
    ];
    const asks = [{ id: uid(), question: 'Was können wir am Wochenende für Gäste kochen, das sich gut vorbereiten lässt?', item_id: null, created_at: daysAgo(2),
      answer: 'Zwei Rezepte aus eurer Library passen sehr gut:\n- **Kärntner Kasnudeln** – roh einfrieren, am Tag nur kochen und braune Butter machen.\n- **Wolfsbarsch in Salzkruste** – Kruste am Vortag mischen, Show-Effekt beim Aufbrechen.\n\nAls Vorspeise die **Karotten-Tomaten-Suppe**, die sich bis zu 3 Tage vorher kochen lässt.',
      sources: [{ id: items[1].id, title: items[1].title }, { id: items[2].id, title: items[2].title }, { id: items[3].id, title: items[3].title }] }];
    return { folders, items, asks, finds: [demoWeekly()] };
  }

  // Events in the demo are made up and placed around today's date.
  const pad2 = (n) => String(n).padStart(2, '0');
  const dayStr = (d) => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  function dayPlus(n, time) { const d = new Date(); d.setDate(d.getDate() + n); return dayStr(d) + (time ? 'T' + time : ''); }
  function nextWeekday(wd, time) { const now = new Date().getDay(); let n = (wd - now + 7) % 7; if (n === 0 && wd !== now) n = 7; return dayPlus(n, time); }
  function weekendDays() { const wd = new Date().getDay(); if (wd === 5 || wd === 6) return [0, 7 - wd]; if (wd === 0) return [0, 0]; return [5 - wd, 7 - wd]; }
  const POOL = [
    ['Supper Club: Levante-Abend', 'food', 'Kleine Küche im 2. Bezirk', '19:00', '45 € mit Weinbegleitung', 'Acht Gänge, ein langer Tisch – passt zu eurer Liebe für Pop-ups.'],
    ['Street-Food-Markt in der Halle', 'market', 'Alte Markthalle', '12:00', 'Eintritt frei', '25 Stände, viel Asiatisches.'],
    ['House & Disco bis Sonnenaufgang', 'club', 'Club unter der Brücke', '23:00', '15 €', 'Zwei Floors, Disco-Klassiker und House.'],
    ['Akustik-Konzert im Hof', 'concert', 'Kulturhof', '20:00', '22 €', 'Singer-Songwriterin, sehr intim.'],
    ['Jazz am Sonntag', 'live_music', 'Bar am Eck', '18:00', 'Eintritt frei', 'Entspannter Ausklang des Wochenendes.'],
    ['Taco-Pop-up mit Mezcal-Bar', 'food', 'Hinterhof-Kantine', '17:00', 'ab 4 € pro Taco', 'Gastköche aus Oaxaca, nur ein Abend.'],
    ['Vinyl-Flohmarkt', 'market', 'Stadtbahnbögen', '10:00', 'Eintritt frei', 'Für Plattenjäger.'],
    ['Ausstellung: Junge Fotografie', 'culture', 'Galerie am Kanal', '11:00', '8 €', 'Letztes Wochenende der Schau.'],
  ];
  function poolEvents(from, kinds, n) {
    return POOL.filter((p) => !kinds.length || kinds.includes(p[1])).slice(0, n).map((p, k) => ({
      name: p[0], kind: p[1], starts: dayPlus(from + (k % 3 === 2 && from < 6 ? 1 : 0), p[3]), ends: null, date_text: null, venue: p[2], address: null,
      city: 'Wien', price: p[4], url: 'https://example.com/demo-event-' + (k + 1), recurring: null, summary: p[5] + ' (Demo)' }));
  }
  function demoWeekly() {
    const [a, b] = weekendDays();
    return { id: uid(), kind: 'weekly', query: 'Wochenende', city: 'Wien', date_from: dayPlus(a), date_to: dayPlus(b), status: 'ready', error: null, created_at: new Date().toISOString(), events: poolEvents(a, [], 6) };
  }

  let db = null;
  const KEY = 'library.demo.v4'; // v4: topics with icons and categories, events
  function load() {
    if (db) return db;
    try { db = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { db = null; }
    if (!db || !db.folders) db = seed();
    return db;
  }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (e) { /* ignore */ } }
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const clone = (x) => JSON.parse(JSON.stringify(x));

  function pathOf(id) {
    const out = []; let cur = db.folders.find((f) => f.id === id); let g = 0;
    while (cur && g++ < 20) { out.unshift(cur.name); cur = db.folders.find((f) => f.id === cur.parent_id); }
    return out.join(' › ');
  }
  function textOf(i) {
    return [i.title, i.summary, (i.tags || []).join(' '), pathOf(i.folder_id), i.recipe ? i.recipe.ingredients.map((x) => x.item).join(' ') : '',
      (i.places || []).map((p) => [p.name, p.city, p.area].join(' ')).join(' '), (i.tips || []).join(' ')].join(' ').toLowerCase();
  }

  function analyse(it) {
    Object.assign(it, { status: 'ready', title: 'Cacio e pepe wie in Rom', content_type: 'recipe', folder_id: db.folders.find((f) => f.name === 'Italian & Mediterranean').id,
      summary: 'Drei Zutaten, ein Trick: die Emulsion aus Pecorino und Nudelwasser.', tags: ['pasta', 'rom', 'schnell', 'hauptgang'], error: null,
      recipe: { servings: '2', total_time: '15 Min.', complete: true, notes: null, ingredients: [{ quantity: '200 g', item: 'Tonnarelli', group: null }, { quantity: '80 g', item: 'Pecorino Romano, fein gerieben', group: null }, { quantity: '2 TL', item: 'schwarzer Pfeffer, grob', group: null }],
        steps: ['Pfeffer trocken anrösten.', 'Nudeln in wenig Salzwasser kochen.', 'Pecorino mit etwas Nudelwasser zur Creme rühren.', 'Nudeln mit Pfeffer und Creme schwenken, nicht mehr auf der Hitze.'] },
      chef: { verdict: 'Simpel, aber Technik pur – gelingt mit Übung perfekt.', refinement: 'raffiniert', difficulty: 'mittel', active_time: '15 Min.', course: 'Hauptgang',
        upgrades: ['Ein Teil Pecorino durch Kärntner Bergkäse ersetzen – nussiger.'], local_seasonal: [], in_season_now: true, season_note: 'Ganzjährig.', prep_ahead: [], storage_safety: [], leftovers: [], warnings: ['Pfanne vom Herd, sonst klumpt der Käse.'], pairing: 'Frascati oder ein leichter Blaufränkisch' } });
  }

  function answerFor(question, itemId) {
    const words = question.toLowerCase().split(/[^a-zäöüß0-9]+/).filter((w) => w.length > 3).map((w) => w.slice(0, Math.max(4, w.length - 2)));
    const ready = db.items.filter((i) => i.status === 'ready');
    const focus = itemId ? ready.find((i) => i.id === itemId) : null;
    let hits = ready.map((i) => ({ i, s: words.filter((w) => textOf(i).includes(w)).length })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).map((x) => x.i).slice(0, 3);
    if (focus) {
      const c = focus.chef;
      const prep = c && c.prep_ahead && c.prep_ahead[0];
      return { sources: [focus], answer: `Zu **${focus.title}**:\n` + (focus.recipe ? `- Aufwand: ${c ? c.difficulty : 'mittel'}, aktiv ca. ${(c && c.active_time) || focus.recipe.total_time}\n` : '') +
        (prep ? `- Vorbereiten: ${prep.what} ${prep.when} (${prep.how})\n` : '') + (c && c.pairing ? `- Dazu: ${c.pairing}\n` : '') +
        (focus.places && focus.places.length ? `- ${focus.places.length} Orte gespeichert, z. B. **${focus.places[0].name}** (${focus.places[0].note})\n` : '') +
        '\n_Demo: In der echten App beantwortet der Assistent deine Frage frei._' };
    }
    if (!hits.length) return { sources: [], answer: 'Dazu habe ich in eurer Library nichts gefunden.\n\n_Demo: Probier z. B. „Karotten“, „Buenos Aires“, „Gäste“ oder „Wien“. In der echten App beantwortet der Assistent jede Frage frei und ergänzt allgemeines Wissen._' };
    return { sources: hits, answer: 'Das passt aus eurer Library:\n' + hits.map((i) => `- **${i.title}** – ${i.summary}`).join('\n') +
      '\n\n_Demo: In der echten App formuliert der Assistent eine richtige Antwort, mit Küchenchef-Tipps._' };
  }

  let demoId = 0;
  function DEMO_INTEREST(name, goal) {
    return {
      id: 'int' + (++demoId) + Date.now(), name, goal, status: 'active', folder_id: null, created_at: new Date().toISOString(),
      plan: {
        starter: ['Lass dir das Rad im Fachhandel einstellen (Bike-Fitting) – das spart Knie und Rücken.', 'Fang mit 2–3 lockeren Ausfahrten pro Woche à 60–90 Minuten an, Tempo so, dass du noch reden kannst.', 'Plane die ersten Runden flach und ohne viel Verkehr – Höhenmeter kommen nach ein paar Wochen von selbst.'],
        searches: [{ q: 'rennrad anfänger tipps', why: 'Einstieg' }, { q: 'road cycling beginner mistakes', why: 'Typische Fehler' }, { q: 'rennrad trainingsplan grundlagen', why: 'Ausdauer aufbauen' }, { q: 'cycling cadence drills', why: 'Technik' }],
        hashtags: ['rennrad', 'roadcycling', 'cyclinglife', 'radsport'],
        creators: [{ u: 'gcn', why: 'Global Cycling Network – Technik und Training' }],
        web: [{ q: 'GCN road cycling for beginners', why: 'Video-Einstieg' }, { q: 'Grundlagenausdauer Rennrad Trainingsplan', why: 'Plan für die ersten Wochen' }],
      },
    };
  }
  function DEMO_TASTE() {
    const c = (u, area, saved, liked, commented) => ({ u, area, score: saved * 4 + liked * 1.5 + commented * 3, saved, liked, commented, searched: 0, following: true, library: 0, pinned: false, hidden: false });
    return {
      creators: [c('notorious_foodie', 'Cooking', 14, 40, 2), c('gnocchi.nonna', 'Cooking', 9, 22, 0), c('wien.isst', 'Travel & Places', 6, 18, 1),
        c('asado.argentino', 'Cooking', 5, 12, 0), c('ai.daily.tips', 'AI & Tech', 4, 9, 0), c('altbau.living', 'Home & Interior', 3, 15, 0),
        c('koralpe.trails', 'Sport & Outdoors', 2, 6, 0), c('ba.eats', 'Travel & Places', 4, 3, 1)].sort((a, b) => b.score - a.score),
      topics: [{ name: 'Cooking', weight: 300 }, { name: 'Travel & Places', weight: 80 }, { name: 'Pasta' }, { name: 'Vienna' }],
      searches: ['karotten tomaten', 'parrilla buenos aires', 'one pot pasta'], imported_at: null,
      interests: [DEMO_INTEREST('Rennradfahren', 'Ich fange mit Rennradfahren an und will fitter und schneller werden.')],
    };
  }
  function eventPrefs() { return Object.assign({ city: 'Wien', likes: 'Food-Pop-ups und Supper Clubs, House und Disco, Jazz-Bars, Naturwein', sources: ['noodlelab', 'keller.fuenfzehn'], hashtags: ['foodpopupwien', 'wienevents'] }, db.eventPrefs || {}); }
  async function eventsApi(method, path, body) {
    db.finds = db.finds || [demoWeekly()];
    const ai = true;
    if (method === 'GET' && path === '/events') {
      const t = new Date(); const today = dayStr(t);
      if (!db.finds.some((f) => f.kind === 'weekly' && f.date_to >= today)) db.finds.unshift(demoWeekly());
      save(); return clone({ prefs: eventPrefs(), finds: db.finds, today, ai });
    }
    if (method === 'POST' && path === '/events/find') {
      await wait(1800);
      const q = String(body.q || '').toLowerCase();
      const kinds = [['food', /food|supper|essen/], ['club', /clubnächte|partys/], ['concert', /konzert/], ['live_music', /live/], ['market', /märkt|markt/], ['culture', /ausstell|kultur|kino/]].filter(([, re]) => re.test(q)).map(([k]) => k);
      const from = body.from ? Math.round((new Date(body.from + 'T12:00:00') - new Date(dayStr(new Date()) + 'T12:00:00')) / 864e5) : 0;
      const f = { id: uid(), kind: 'search', query: body.q, city: body.city || 'Wien', date_from: body.from, date_to: body.to, status: 'ready', error: null, created_at: new Date().toISOString(), events: poolEvents(Math.max(0, from), kinds, 5) };
      db.finds.unshift(f); save(); return clone(f);
    }
    if (method === 'POST' && path === '/events/weekly') { await wait(1200); const f = demoWeekly(); db.finds.unshift(f); save(); return clone(f); }
    if (method === 'POST' && path === '/events/save') {
      const e = body.event || {};
      const folder = db.folders.find((f) => !f.parent_id && f.name === 'Events');
      const it = { id: uid(), source: 'web', ig_code: null, url: e.url || 'https://example.com', folder_id: folder ? folder.id : null, auto_filed: false, title: e.name, summary: e.summary, content_type: 'event', event: e, tags: [e.kind], status: 'ready', created_at: new Date().toISOString(), cover_path: null };
      db.items.unshift(it); save(); return clone(it);
    }
    if (method === 'PATCH' && path === '/events/prefs') { db.eventPrefs = Object.assign({}, db.eventPrefs, body); save(); return clone(eventPrefs()); }
    throw new Error('Not available in the demo');
  }

  async function api(method, path, body) {
    load(); body = body || {};
    await wait(150);
    const parts = path.split('/').filter(Boolean);
    if (method === 'GET' && path === '/library') return clone({ folders: db.folders, items: db.items, asks: db.asks, ai: 'claude-api', demo: true });
    if (method === 'POST' && path === '/ask') {
      await wait(900);
      const r = answerFor(String(body.question || ''), body.item_id);
      const a = { id: uid(), question: String(body.question || ''), answer: r.answer.replace(/_/g, ''), item_id: body.item_id || null, sources: r.sources.map((i) => ({ id: i.id, title: i.title })), created_at: new Date().toISOString() };
      db.asks.unshift(a); save(); return clone(a);
    }
    if (method === 'POST' && path === '/queue/analyse') {
      await wait(1200);
      db.items.filter((i) => i.status === 'waiting_ai').forEach(analyse); save();
      return { done: 1, remaining: 0 };
    }
    if (method === 'POST' && path === '/queue/scrape') return { done: 0, remaining: 0 };
    if (method === 'POST' && path === '/import') throw new Error('Import isn’t available in the demo.');
    if (method === 'GET' && path === '/taste') { const t = db.taste || (db.taste = DEMO_TASTE()); return clone(Object.assign({}, t, { events: eventPrefs() })); }
    if (path.startsWith('/events')) return eventsApi(method, path, body);
    if (method === 'POST' && path === '/taste/import') throw new Error('Import isn’t available in the demo.');
    if (path.startsWith('/interests')) {
      const t = db.taste || (db.taste = DEMO_TASTE()); t.interests = t.interests || [];
      const id = path.split('/')[2]; const it = t.interests.find((x) => x.id === id);
      let out;
      if (method === 'POST' && !id) { out = DEMO_INTEREST(body.text.length > 30 ? body.text.slice(0, 30) + '…' : body.text, body.text); out.plan.starter = ['Demo: In der echten App schreibt der Assistent hier passende Einstiegstipps.']; out.plan.searches = [{ q: body.text.slice(0, 60), why: '' }]; out.plan.hashtags = []; out.plan.creators = []; t.interests.unshift(out); }
      else if (!it) throw new Error('Not found');
      else if (method === 'POST') { it.plan.searches.push({ q: it.name + ' tipps fortgeschritten', why: 'Demo' }); out = it; }
      else if (method === 'PATCH') { Object.assign(it, body); out = it; }
      else if (method === 'DELETE') { t.interests = t.interests.filter((x) => x !== it); out = { ok: true }; }
      save(); return clone(out);
    }
    if (method === 'POST' && path === '/taste/creator') {
      const t = db.taste || (db.taste = DEMO_TASTE()); const c = t.creators.find((x) => x.u === body.u);
      if (c) { Object.assign(c, body); if (body.pinned) c.hidden = false; if (body.hidden) c.pinned = false; }
      t.creators.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.score - a.score); save(); return { ok: true };
    }
    if (parts[0] === 'items') {
      if (method === 'POST' && parts.length === 1) {
        const m = String((body.url || '') + ' ' + (body.text || '')).match(/https?:\/\/\S+/);
        if (!m) throw new Error('No link found');
        const it = { id: uid(), url: m[0], source: /instagram\.com/.test(m[0]) ? 'instagram' : 'web', ig_code: (m[0].match(/\/(?:p|reel)\/([\w-]+)/) || [])[1] || null,
          folder_id: body.folder_id || null, auto_filed: !body.folder_id, status: 'pending', cover_path: 'demo:pasta', created_at: new Date().toISOString(), note: body.note || '' };
        db.items.unshift(it); save();
        setTimeout(() => { analyse(it); if (body.folder_id) it.folder_id = body.folder_id; save(); }, 2500);
        return clone(it);
      }
      const it = db.items.find((i) => i.id === parts[1]);
      if (!it) throw new Error('Not found');
      if (method === 'POST' && parts[2] === 'reprocess') { it.status = 'processing'; save(); setTimeout(() => { analyse(it); save(); }, 2000); return clone(it); }
      if (method === 'PATCH') { Object.assign(it, body); if ('folder_id' in body) it.auto_filed = false; save(); return clone(it); }
      if (method === 'DELETE') { db.items = db.items.filter((i) => i !== it); save(); return { ok: true }; }
    }
    if (parts[0] === 'folders') {
      if (method === 'POST' && parts.length === 1) { const f = { id: uid(), name: String(body.name || 'New folder'), parent_id: body.parent_id || null, icon: body.icon || null, position: body.position ?? null }; db.folders.push(f); save(); return clone(f); }
      const f = db.folders.find((x) => x.id === parts[1]);
      if (!f) throw new Error('Not found');
      if (method === 'PATCH') { Object.assign(f, body); save(); return clone(f); }
      if (method === 'DELETE') {
        db.items.forEach((i) => { if (i.folder_id === f.id) i.folder_id = f.parent_id; });
        db.folders.forEach((x) => { if (x.parent_id === f.id) x.parent_id = f.parent_id; });
        db.folders = db.folders.filter((x) => x !== f); save(); return { ok: true };
      }
    }
    if (parts[0] === 'asks' && method === 'DELETE') { db.asks = db.asks.filter((a) => a.id !== parts[1]); save(); return { ok: true }; }
    throw new Error('Not available in the demo');
  }

  function reset() { db = null; try { localStorage.removeItem(KEY); } catch (e) { /* ignore */ } }

  window.LibraryDemo = { api, cover: (p) => cover(String(p).replace(/^demo:/, '')), reset };
})();
