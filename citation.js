/**
 * Narzędzie: Citation Helper
 * Dodaje trzy nowe guziki:
 *   1. Bibliografia – okno które umożliwia dodawanie biobliografii
 *   2. Odn/Podprzypisy – wstawia szablon {{odn}} w miejsce kursora
 *   3. Cytuj – wstawia dany szablon cytuj bezpośrenido
 *
 * dokumentacja skryptu: [[Wikipedia:Narzędzia/CitationHelper]]
 *
 * konfiguracja:
 *
 * var  citationHelper = {
 *   page: 'Wikipedysta:<user>/brudnopis'
 * };
 *
 * strona wkazywana w page, powinna zawierać książki używające szablonów {{Cytuj ...}}
 *
 * @author [[w:pl:User:Jcubic]]
 * @date 2026-12-06 20:44:03+0100
 */
(() => {
    /* v8 ignore start -- GUI initialization and editor integration */
    let api;
    let sourceBooks = [];
    let windowManager;
    let normalizationManager;
    let bibDialog, odnDialog, inlineRefDialog, normalizationDialog;
    let codeMirror;

    initAPI();

    // Nazwa parametru z numerem strony, osobno dla każdego szablonu
    // cytowania. Szablon spoza tej mapy nie dostaje numeru strony — okno
    // przypisu nie pokazuje wtedy tego pola.
    const pageParams = {
        'Cytuj': 's',
        'Cytuj książkę': 'strony',
        'Cytuj pismo': 'strony',
        'Cytuj stronę': 'strony'
    };

    const DEFAULT_TEMPLATE = 'Cytuj książkę';

    // Tryby pola `details` podprzypisu w oknie odnośnika.
    const DETAILS_PAGE = 'strona';
    const DETAILS_CUSTOM = 'własny';

    const citationHelper = window.citationHelper || {};

    function log() {
        if (citationHelper.debug) {
            console.log.apply(console, arguments);
        }
    }

    log('[citation] script loaded');

    const page = citationHelper.page || 'Wikipedysta:Kerim44/brudnopis';

    log('[citation] fetching bibliography from:', page);
    getBibliography(page).then(books => {
        sourceBooks = books || [];
        log('[citation] sourceBooks loaded:', sourceBooks.length);
    }).catch(function (err) {
        console.error('[citation] getBibliography failed:', err);
    });

    // Uruchamiane na końcu pliku: mw.hook pamięta ostatnie wywołanie, więc
    // gdy skrypt doładuje się po starcie edytora wizualnego, `add` wywołuje
    // initVE od razu. Przy rejestracji na początku pliku dalsza jego część
    // (m.in. metody prototypów) nie byłaby jeszcze wykonana.
    function registerEditorHooks() {
        mw.hook('ext.CodeMirror.ready').add(function (cm) {
            codeMirror = cm;
        });

        mw.hook('ve.activationComplete').add(() => {
            log('[citation] VE activation complete');
            initVE();
        });

        if (mw.config.get('wgAction') === 'edit' || mw.config.get('wgAction') === 'submit') {
            log('[citation] loading WikiEditor modules...');
            mw.loader.using(['jquery.textSelection', 'ext.gadget.lib-toolbar', 'oojs-ui-windows']).then(() => {
                log('[citation] WikiEditor modules loaded, initializing...');
                initWikiEditor();
                log('[citation] WikiEditor initialized');
            }).catch(function (err) {
                console.error('[citation] mw.loader.using failed:', err);
            });
        }
    }

    function initVE() {
        windowManager = new OO.ui.WindowManager();
        $(document.body).append(windowManager.$element);

        defineBibliographyDialog();
        defineOdnDialog();
        defineInlineRefDialog();
        defineNormalizationDialog();

        // Ikona `book` dla przycisku przypisu — VE nie ładuje tego pakietu sam.
        mw.loader.load('oojs-ui.styles.icons-content');

        bibDialog = new BibliographyDialog();
        odnDialog = new OdnDialog();
        inlineRefDialog = new InlineRefDialog();
        windowManager.addWindows([bibDialog, odnDialog, inlineRefDialog]);

        normalizationManager = new OO.ui.WindowManager();
        $(document.body).append(normalizationManager.$element);
        normalizationDialog = new NormalizationDialog();
        normalizationManager.addWindows([normalizationDialog]);

        // Bibliography tool
        function BibTool() { BibTool.super.apply(this, arguments); }
        OO.inheritClass(BibTool, OO.ui.Tool);
        BibTool.static.name = 'bibliographyTool';
        BibTool.static.icon = 'references';
        BibTool.static.title = 'Bibliografia';
        BibTool.static.autoAddToCatchall = false;
        BibTool.prototype.onUpdateState = function () {
            var surface = ve.init.target && ve.init.target.getSurface && ve.init.target.getSurface();
            this.toggle(!!surface);
        };
        BibTool.prototype.onSelect = function () {
            this.setActive(false);
            var surface = ve.init.target.getSurface();
            var surfaceModel = surface.getModel();
            var selection = surfaceModel.getSelection();
            var cursor = selection instanceof ve.dm.LinearSelection
                ? selection.getRange().start
                : 0;
            getPageWikitext(surface).then(function (source) {
                var result = readAllBibliography(source);
                var instance = windowManager.openWindow(bibDialog, {
                    surface: surface,
                    source: source,
                    existingMain: result.main,
                    existingNested: result.nested
                });
                instance.closed.then(function () {
                    // Po zamknięciu okna VE ustawia kursor na początku
                    // dokumentu — nad artykułem podświetla się "Wstaw akapit",
                    // a widok podskakuje. Wracamy tam, gdzie kursor był.
                    restoreCursor(surfaceModel, cursor);
                });
            });
        };

        // Dialogi wstawiające pojedynczą referencję w miejscu kursora —
        // kursor wraca za wstawiony tekst po zamknięciu okna.
        function openInsertDialog(dialog, booksPromise) {
            var surface = ve.init.target.getSurface();
            var surfaceModel = surface.getModel();
            var fragment = surfaceModel.getFragment();
            surface.getView().deactivate(false);
            $.when(booksPromise).then(function (books) {
                var instance = windowManager.openWindow(dialog, {
                    surface: surface,
                    books: books,
                    fragment: fragment
                });
                instance.closed.then(function () {
                    surface.getView().activate(true);
                    if (dialog._savedEndPos) {
                        surfaceModel.setLinearSelection(new ve.Range(dialog._savedEndPos));
                        dialog._savedEndPos = null;
                    }
                    if (codeMirror && codeMirror.isActive) {
                        codeMirror.focus();
                    } else {
                        surface.getView().$attachedRootNode[0].focus();
                    }
                });
            });
        }

        // Odn tool
        function OdnTool() { OdnTool.super.apply(this, arguments); }
        OO.inheritClass(OdnTool, OO.ui.Tool);
        OdnTool.static.name = 'odnTool';
        OdnTool.static.icon = 'reference';
        OdnTool.static.title = 'Odnośnik (odn)';
        OdnTool.static.autoAddToCatchall = false;
        OdnTool.prototype.onUpdateState = function () {
            var surface = ve.init.target && ve.init.target.getSurface && ve.init.target.getSurface();
            this.toggle(!!surface);
        };
        OdnTool.prototype.onSelect = function () {
            this.setActive(false);
            var surface = ve.init.target.getSurface();
            var books = getPageWikitext(surface).then(function (source) {
                var result = readAllBibliography(source);
                return result.main.concat(result.nested);
            });
            openInsertDialog(odnDialog, books);
        };

        // Inline reference tool
        function InlineRefTool() { InlineRefTool.super.apply(this, arguments); }
        OO.inheritClass(InlineRefTool, OO.ui.Tool);
        InlineRefTool.static.name = 'inlineRefTool';
        InlineRefTool.static.icon = 'book';
        InlineRefTool.static.title = 'Przypis z książką';
        InlineRefTool.static.autoAddToCatchall = false;
        InlineRefTool.prototype.onUpdateState = function () {
            var surface = ve.init.target && ve.init.target.getSurface && ve.init.target.getSurface();
            this.toggle(!!surface);
        };
        InlineRefTool.prototype.onSelect = function () {
            this.setActive(false);
            openInsertDialog(inlineRefDialog, sourceBooks);
        };

        // Register tools and add to toolbar
        ve.ui.toolFactory.register(BibTool);
        ve.ui.toolFactory.register(OdnTool);
        ve.ui.toolFactory.register(InlineRefTool);

        var toolbar = ve.init.target.getToolbar();

        var toolGroup = new OO.ui.BarToolGroup(toolbar, {
            include: ['bibliographyTool', 'odnTool', 'inlineRefTool']
        });
        toolbar.addItems([toolGroup]);

        // Workaround for OOUI bug: registering tools in ve.ui.toolFactory
        // triggers onToolFactoryRegister on all existing tool groups, which
        // re-creates previously destroyed tools (like notices). Re-destroy
        // the notices tool if the page has no edit notices.
        var editNotices = ve.init.target.getEditNotices && ve.init.target.getEditNotices();
        if ((!editNotices || !editNotices.length) && toolbar.tools.notices) {
            toolbar.tools.notices.destroy();
            toolbar.tools.notices = null;
        }

    }

    // =========================================================================
    //  WikiEditor (old editor) integration
    // =========================================================================
    function initWikiEditor() {
        windowManager = new OO.ui.WindowManager();
        $(document.body).append(windowManager.$element);

        defineBibliographyDialog();
        defineOdnDialog();
        defineInlineRefDialog();
        defineNormalizationDialog();

        mw.util.addCSS(
            'html.skin-theme-clientpref-night #citation-bib-btn,' +
            'html.skin-theme-clientpref-night #citation-odn-btn,' +
            'html.skin-theme-clientpref-night #citation-ref-btn {' +
            '  filter: invert(1) hue-rotate(180deg);' +
            '}' +
            '@media (prefers-color-scheme: dark) {' +
            '  html.skin-theme-clientpref-os #citation-bib-btn,' +
            '  html.skin-theme-clientpref-os #citation-odn-btn,' +
            '  html.skin-theme-clientpref-os #citation-ref-btn {' +
            '    filter: invert(1) hue-rotate(180deg);' +
            '  }' +
            '}'
        );

        bibDialog = new BibliographyDialog();
        odnDialog = new OdnDialog();
        inlineRefDialog = new InlineRefDialog();
        windowManager.addWindows([bibDialog, odnDialog, inlineRefDialog]);

        normalizationManager = new OO.ui.WindowManager();
        $(document.body).append(normalizationManager.$element);
        normalizationDialog = new NormalizationDialog();
        normalizationManager.addWindows([normalizationDialog]);

        var $textbox = $('#wpTextbox1');

        toolbarGadget.addButton({
            title: 'Bibliografia',
            alt: 'Bib',
            id: 'citation-bib-btn',
            oldIcon: 'https://upload.wikimedia.org/wikipedia/commons/e/ef/Button_cite_book.png',
            newIcon: 'https://upload.wikimedia.org/wikipedia/commons/6/60/OOjs_UI_icon_references-ltr.svg',
            onclick: function () {
                var source = $textbox.textSelection('getContents');
                var result = readAllBibliography(source);
                windowManager.openWindow(bibDialog, {
                    surface: null,
                    existingMain: result.main,
                    existingNested: result.nested
                });
            }
        });

        toolbarGadget.addButton({
            title: 'Odnośnik (odn)',
            alt: 'Odn',
            id: 'citation-odn-btn',
            oldIcon: 'https://upload.wikimedia.org/wikipedia/commons/c/c0/OOjs_UI_icon_quotes-ltr.svg',
            newIcon: 'https://upload.wikimedia.org/wikipedia/commons/c/c0/OOjs_UI_icon_quotes-ltr.svg',
            onclick: function () {
                var source = $textbox.textSelection('getContents');
                var result = readAllBibliography(source);
                var pageBooks = result.main.concat(result.nested);
                windowManager.openWindow(odnDialog, {
                    surface: null,
                    books: pageBooks,
                    fragment: null
                });
            }
        });

        toolbarGadget.addButton({
            title: 'Przypis z książką',
            alt: 'Ref',
            id: 'citation-ref-btn',
            oldIcon: 'https://upload.wikimedia.org/wikipedia/commons/8/8f/OOjs_UI_icon_book-ltr.svg',
            newIcon: 'https://upload.wikimedia.org/wikipedia/commons/8/8f/OOjs_UI_icon_book-ltr.svg',
            onclick: function () {
                windowManager.openWindow(inlineRefDialog, {
                    surface: null,
                    books: sourceBooks,
                    fragment: null
                });
            }
        });
    }

    // =========================================================================
    //  WikiEditor content manipulation
    // =========================================================================
    function updateBibliographyWikiEditor(mainBooks) {
        var $textbox = $('#wpTextbox1');
        var source = $textbox.textSelection('getContents');
        var newSource;
        if (loadSetting('podprzypisy', false)) {
            newSource = insertReferencesSection(migrateOdnToSubRefs(source), mainBooks);
        } else {
            newSource = insertBibliographySection(source, buildBibEntries(mainBooks));
        }

        if (newSource !== source) {
            var scrollTop = $textbox.scrollTop();
            if (codeMirror && codeMirror.isActive) {
                codeMirror.toggle(false);
                $textbox.textSelection('setContents', newSource);
                codeMirror.toggle(true);
            } else {
                $textbox.textSelection('setContents', newSource);
            }
            setTimeout(function () { $textbox.scrollTop(scrollTop); }, 0);
        }
    }

    // Wartość z dialogu znaczy co innego w zależności od `mode`: w trybie
    // `strona` to numer strony (dostaje przedrostek "s."), w trybie `własny`
    // to gotowa treść atrybutu `details`. {{odn}} przyjmuje tylko stronę.
    function buildReferenceString(book, value, mode) {
        if (!loadSetting('podprzypisy', false)) {
            return buildOdnString(book, value);
        }
        return mode === DETAILS_CUSTOM
            ? buildSubRefString(book, '', value)
            : buildSubRefString(book, value);
    }

    function readAllBibliography(source) {
        var legacy = parseExistingBibliography(source);
        var subref = parseSubReferences(source);
        var seen = {};
        var main = [];
        // Wpisy sub-ref mają pierwszeństwo (są w nowym formacie); duplikaty
        // dedupujemy po kluczu wpisu, żeby migracja z odn nie pokazała
        // tej samej książki dwa razy. Klucz obejmuje rozdział — dwa rozdziały
        // tej samej książki to osobne pozycje bibliografii.
        subref.concat(legacy.main).forEach(function (b) {
            var k = entryKey(b);
            if (!seen[k]) {
                seen[k] = true;
                main.push(b);
            }
        });
        return { main: main, nested: legacy.nested };
    }

    function insertAtCursorWikiEditor(text) {
        $('#wpTextbox1').textSelection('replaceSelection', text);
    }

    // =========================================================================
    //  Bibliography Dialog
    // =========================================================================
    var BibliographyDialog;
    function defineBibliographyDialog() {
        BibliographyDialog = function (config) {
            BibliographyDialog.super.call(this, config || {});
        };
        OO.inheritClass(BibliographyDialog, OO.ui.ProcessDialog);

        BibliographyDialog.static.name = 'bibliographyDialog';
        BibliographyDialog.static.title = 'Zarządzanie bibliografią';
        BibliographyDialog.static.size = 'medium';
        BibliographyDialog.static.actions = [
            { action: 'save', label: 'Zapisz', flags: ['primary', 'progressive'] },
            { action: 'normalize', icon: 'editUndo', title: 'Normalizuj bibliografię ze strony źródłowej', flags: 'progressive' },
            { action: 'cleanup', icon: 'trash', title: 'Usuń nieużywane referencje', flags: 'destructive' },
            { label: 'Anuluj', flags: ['safe', 'close'] }
        ];

        BibliographyDialog.prototype.initialize = function () {
            BibliographyDialog.super.prototype.initialize.apply(this, arguments);
            this.panel = new OO.ui.PanelLayout({ padded: true, expanded: false });
            this.filterInput = new OO.ui.TextInputWidget({
                placeholder: 'Filtruj...',
                icon: 'search'
            });
            this.filterInput.on('change', this._onFilterChange.bind(this));
            this.$list = $('<div>').css({
                'overflow-y': 'auto',
                'max-height': '300px',
                'margin-top': '0.75em'
            });
            this.$messages = $('<div>').css({ 'margin-top': '0.75em' });

            this.sortCheckbox = new OO.ui.CheckboxInputWidget({
                selected: loadSetting('sort', false)
            });
            this.sortCheckbox.on('change', function (selected) {
                saveSetting('sort', selected);
            });
            var sortField = new OO.ui.FieldLayout(this.sortCheckbox, {
                label: 'Sortuj bibliografię (nazwisko, rok)',
                align: 'inline'
            });

            this.podprzypisyCheckbox = new OO.ui.CheckboxInputWidget({
                selected: loadSetting('podprzypisy', false)
            });
            this.podprzypisyCheckbox.on('change', function (selected) {
                saveSetting('podprzypisy', selected);
            });
            var podField = new OO.ui.FieldLayout(this.podprzypisyCheckbox, {
                label: 'Podprzypisy (sub-references, zamiast {{odn}})',
                align: 'inline'
            });

            var optionsFieldset = new OO.ui.FieldsetLayout({
                label: 'Opcje',
                items: [sortField, podField]
            });
            this.$options = $('<div>').css({ 'margin-top': '0.75em' });
            this.$options.append(optionsFieldset.$element);

            this.panel.$element.append(
                this.filterInput.$element,
                this.$list,
                this.$messages,
                this.$options
            );
            this.$body.append(this.panel.$element);
        };

        BibliographyDialog.prototype.getBodyHeight = function () {
            if (this.$body && this.$body[0] && this.$body[0].scrollHeight) {
                return this.$body[0].scrollHeight;
            }
            return 400;
        };

        BibliographyDialog.prototype.getSetupProcess = function (data) {
            return BibliographyDialog.super.prototype.getSetupProcess.call(this, data)
                .next(function () {
                    this._surface = data.surface;
                    this._source = data.source;
                    this.$list.empty();
                    this.$messages.empty();
                    this._checkboxes = [];
                    this.filterInput.setValue('');

                    var existingMain = data.existingMain || [];
                    var existingNested = data.existingNested || [];
                    this._existingMain = existingMain;

                    var articleFix = fixMissingOdn(existingMain);
                    this._odnArticleCount = articleFix.count;
                    sourceBooks.forEach(function (book) {
                        if (!book.odn) {
                            log('[citation] brak odn: ' + stringifyTemplate(book._templateName || 'Cytuj książkę', book));
                            book._odnMissing = true;
                            ensureOdn(book);
                        }
                    });

                    var mainKeys = {};
                    existingMain.forEach(function (eb) {
                        mainKeys[bookKey(eb)] = true;
                    });
                    var nestedKeys = {};
                    existingNested.forEach(function (eb) {
                        nestedKeys[bookKey(eb)] = true;
                    });

                    var sourceGroups = {};
                    var sourceGroupOrder = [];
                    sourceBooks.forEach(function (sb) {
                        var key = bookKey(sb);
                        if (!sourceGroups[key]) {
                            sourceGroups[key] = [];
                            sourceGroupOrder.push(key);
                        }
                        sourceGroups[key].push(sb);
                    });

                    var allEntries = [];
                    var seenKeys = {};
                    sourceGroupOrder.forEach(function (key) {
                        if (!seenKeys[key]) {
                            seenKeys[key] = true;
                            var group = sourceGroups[key];
                            if (group.length > 1) {
                                allEntries.push({ type: 'variant', key: key, variants: group });
                            } else {
                                allEntries.push({ type: 'single', key: key, book: group[0] });
                            }
                        }
                    });
                    existingMain.forEach(function (eb) {
                        var key = bookKey(eb);
                        if (!seenKeys[key]) {
                            seenKeys[key] = true;
                            allEntries.push({ type: 'single', key: key, book: eb });
                        }
                    });
                    existingNested.forEach(function (eb) {
                        var key = bookKey(eb);
                        if (!seenKeys[key]) {
                            seenKeys[key] = true;
                            allEntries.push({ type: 'single', key: key, book: eb });
                        }
                    });

                    if (!allEntries.length) {
                        this.$list.append($('<p>').text('Brak książek.'));
                        return;
                    }

                    allEntries.sort(function (a, b) {
                        var aEx = (mainKeys[a.key] || nestedKeys[a.key]) ? 0 : 1;
                        var bEx = (mainKeys[b.key] || nestedKeys[b.key]) ? 0 : 1;
                        return aEx - bEx;
                    });

                    var self = this;
                    allEntries.forEach(function (entry) {
                        var key = entry.key;
                        var isNested = nestedKeys[key] || false;
                        var isMain = mainKeys[key] || false;
                        var isExisting = isMain || isNested;

                        if (entry.type === 'variant') {
                            var variants = entry.variants;
                            var diffFields = findDifferingFields(variants);
                            var label = bookLabel(variants[0]);

                            // Każdy rozdział obecny już w bibliografii zostaje
                            // zaznaczony — inaczej zapis usunąłby wszystkie
                            // poza jednym.
                            var preselected = {};
                            if (isMain) {
                                existingMain.forEach(function (eb) {
                                    if (bookKey(eb) !== key) return;
                                    var matchIdx = findMatchingVariant(eb, variants, diffFields);
                                    if (matchIdx !== -1) {
                                        preselected[matchIdx] = true;
                                    }
                                });
                            }
                            // Pozycja jest w bibliografii, ale żaden wariant
                            // ze strony źródłowej do niej nie pasuje (np. tytuł
                            // rozdziału zmienił się u źródła). Bez zaznaczenia
                            // zapis usunąłby ją po cichu.
                            if (isExisting && !Object.keys(preselected).length) {
                                preselected[0] = true;
                            }

                            var checkbox = new OO.ui.CheckboxInputWidget({
                                selected: isExisting,
                                disabled: isNested
                            });

                            var $variants = $('<div>').css({ margin: '0.25em 0 0.5em 1.5em' });
                            var variantBoxes = variants.map(function (v, i) {
                                var box = new OO.ui.CheckboxInputWidget({
                                    selected: !!preselected[i],
                                    disabled: isNested
                                });
                                var variantField = new OO.ui.FieldLayout(box, {
                                    label: variantLabel(v, diffFields),
                                    align: 'inline'
                                });
                                $variants.append(variantField.$element);
                                return box;
                            });

                            function anyVariantSelected() {
                                return variantBoxes.some(function (box) {
                                    return box.isSelected();
                                });
                            }

                            $variants.toggle(checkbox.isSelected());
                            // Zaznaczenie książki tylko rozwija listę — który
                            // rozdział trafi do bibliografii, wybiera
                            // użytkownik. setSelected(…, true) nie emituje
                            // zdarzenia, więc pola się nie zapętlają.
                            checkbox.on('change', function (selected) {
                                $variants.toggle(selected);
                                if (!selected) {
                                    variantBoxes.forEach(function (box) {
                                        box.setSelected(false, true);
                                    });
                                }
                            });
                            variantBoxes.forEach(function (box) {
                                box.on('change', function () {
                                    checkbox.setSelected(anyVariantSelected(), true);
                                });
                            });

                            var field = new OO.ui.FieldLayout(checkbox, {
                                label: label,
                                align: 'inline'
                            });

                            var $container = $('<div>').addClass('oo-ui-layout oo-ui-fieldLayout');
                            $container.append(field.$element, $variants);

                            var variantLabels = variants.map(function (v) {
                                return variantLabel(v, diffFields);
                            }).join(' ').toLowerCase();

                            self._checkboxes.push({
                                checkbox: checkbox,
                                book: variants[0],
                                variants: variants,
                                variantBoxes: variantBoxes,
                                isNested: isNested,
                                label: label.toLowerCase() + ' ' + variantLabels,
                                $field: $container
                            });

                            self.$list.append($container);
                        } else {
                            var book = entry.book;
                            var label = bookLabel(book);
                            var checkbox = new OO.ui.CheckboxInputWidget({
                                selected: isExisting,
                                disabled: isNested
                            });
                            var field = new OO.ui.FieldLayout(checkbox, {
                                label: label,
                                align: 'inline'
                            });
                            self._checkboxes.push({
                                checkbox: checkbox,
                                book: book,
                                isNested: isNested,
                                label: label.toLowerCase(),
                                $field: field.$element
                            });
                            self.$list.append(field.$element);
                        }
                    });

                    var duplicates = findDuplicateBooks(sourceBooks);
                    duplicates.forEach(function (dup) {
                        var message = new OO.ui.MessageWidget({
                            type: 'warning',
                            label: 'Duplikat: ' + dup.label + ' (' + dup.count + ' kopie bez rozróżnienia)'
                        });
                        self.$messages.append(message.$element);
                    });

                    self._refreshCleanupAbility();
                }, this);
        };

        // Tryb wizualny nie trzyma wikitekstu — serializacja idzie przez API,
        // więc okno pracuje na kopii wczytanej przy otwarciu i odświeżanej
        // po każdym zapisie.
        BibliographyDialog.prototype._readCurrentSource = function () {
            if (isVisualMode(this._surface)) {
                return this._source || '';
            }
            if (this._surface) {
                return this._surface.getModel().getDom();
            }
            return $('#wpTextbox1').textSelection('getContents');
        };

        BibliographyDialog.prototype._refreshCleanupAbility = function () {
            var source = this._readCurrentSource();
            var hasUnused = findUnusedRefNames(source).length > 0 ||
                findUnusedBibliographyBooks(source).length > 0;
            var existing = readAllBibliography(source).main;
            var hasNorm = findNormalizationCandidates(existing, sourceBooks).length > 0;
            this.actions.setAbilities({ cleanup: hasUnused, normalize: hasNorm });
        };

        BibliographyDialog.prototype.getReadyProcess = function (data) {
            var dialog = this;
            return BibliographyDialog.super.prototype.getReadyProcess.call(this, data)
                .next(function () {
                    dialog.updateSize();
                    setTimeout(function () { dialog.filterInput.focus(); }, 200);
                });
        };

        BibliographyDialog.prototype._onFilterChange = function (value) {
            var query = value.toLowerCase().trim();
            this._checkboxes.forEach(function (item) {
                item.$field.toggle(!query || item.label.indexOf(query) !== -1);
            });
        };

        BibliographyDialog.prototype.getActionProcess = function (action) {
            if (action === 'save') {
                var selectedBooks = [];
                this._checkboxes.forEach(function (item) {
                    if (item.isNested || !item.checkbox.isSelected()) return;
                    if (item.variantBoxes) {
                        item.variants.forEach(function (variant, i) {
                            if (item.variantBoxes[i].isSelected()) {
                                selectedBooks.push(variant);
                            }
                        });
                    } else {
                        selectedBooks.push(item.book);
                    }
                });
                var surface = this._surface;
                var odnArticleCount = this._odnArticleCount;
                var odnSourceCount = selectedBooks.filter(function (book) { return book._odnMissing; }).length;
                // Kopie, bo `odn` ustawiane niżej dotyczy tego artykułu —
                // wpisy na stronie źródłowej zostają z `odn=tak`.
                var mainBooks = selectedBooks.map(cloneBook);
                carryOverOdnLetters(mainBooks, this._existingMain);
                mainBooks.forEach(function (book) { ensureOdn(book); });
                if (this.sortCheckbox.isSelected()) {
                    mainBooks = sortBooks(mainBooks);
                }
                // Po sortowaniu, żeby litery szły w kolejności wpisów.
                assignOdnLetters(mainBooks);
                var dialog = this;
                return new OO.ui.Process(function () {
                    function finish() {
                        mw.notify(buildSaveNotification(mainBooks.length, loadSetting('podprzypisy', false)));
                        var notification = buildOdnNotification(odnArticleCount, odnSourceCount);
                        if (notification) {
                            mw.notify($('<span>').html(notification.replace(/odn = tak/g, '<code><small>odn = tak</small></code>')));
                        }
                        dialog.close({ action: 'save' });
                    }
                    if (!surface) {
                        updateBibliographyWikiEditor(mainBooks);
                        finish();
                        return;
                    }
                    return updateBibliography(surface, mainBooks)
                        .then(function (newSource) {
                            if (newSource) dialog._source = newSource;
                            finish();
                        }, function () {
                            mw.notify('Nie udało się zapisać bibliografii.', { type: 'error' });
                        });
                }, this);
            }
            if (action === 'normalize') {
                var surface = this._surface;
                var dialog = this;
                return new OO.ui.Process(function () {
                    var source = dialog._readCurrentSource();
                    var existing = readAllBibliography(source).main;
                    var candidates = findNormalizationCandidates(existing, sourceBooks);
                    if (!candidates.length) {
                        mw.notify('Brak różnic między bibliografią a stroną źródłową.');
                        return;
                    }
                    var applyFn = function (selected) {
                        if (!selected.length) return;
                        var newSource = applyNormalizations(source, selected);
                        if (newSource === source) return;
                        var done = function () {
                            dialog._source = newSource;
                            mw.notify('Znormalizowano ' + selected.length + ' wpis(ów) bibliografii.');
                        };
                        if (surface) {
                            replacePageWikitext(surface, newSource).then(done, function () {
                                mw.notify('Nie udało się znormalizować bibliografii.', { type: 'error' });
                            });
                        } else {
                            $('#wpTextbox1').textSelection('setContents', newSource);
                            done();
                        }
                    };
                    normalizationManager.openWindow(normalizationDialog, {
                        candidates: candidates,
                        apply: applyFn
                    });
                }, this);
            }
            if (action === 'cleanup') {
                var surface = this._surface;
                var dialog = this;
                return new OO.ui.Process(function () {
                    var source = dialog._readCurrentSource();
                    var applyNewSource = function (newSrc) {
                        if (!surface) {
                            $('#wpTextbox1').textSelection('setContents', newSrc);
                            return $.Deferred().resolve(null).promise();
                        }
                        return replacePageWikitext(surface, newSrc).then(function () {
                            dialog._source = newSrc;
                        });
                    };

                    var unusedRefs = findUnusedRefNames(source);
                    var unusedBooks = findUnusedBibliographyBooks(source);
                    if (!unusedRefs.length && !unusedBooks.length) {
                        mw.notify('Brak nieużywanych referencji do usunięcia.');
                        return;
                    }
                    var unusedSet = {};
                    unusedRefs.forEach(function (n) { unusedSet[n] = true; });
                    unusedBooks.forEach(function (b) { unusedSet[refName(b)] = true; });

                    // Wpisy szablonu z wieloma wariantami (rozdziały) — uznaj
                    // checkbox za nieużywany jeśli KAŻDY wariant ma niewykorzystaną
                    // nazwę refa, inaczej zostaw zaznaczony.
                    dialog._checkboxes.forEach(function (item) {
                        var books = item.variants || [item.book];
                        var allUnused = books.every(function (b) { return unusedSet[refName(b)]; });
                        if (allUnused && item.checkbox.isSelected()) {
                            item.checkbox.setSelected(false);
                        }
                    });

                    var newSource = removeUnusedReferences(source);
                    newSource = removeUnusedBibliographyEntries(newSource);
                    return applyNewSource(newSource).then(function () {
                        var removed = unusedRefs.concat(unusedBooks.map(refName));
                        mw.notify('Usunięto nieużywane referencje: ' + removed.join(', '));
                        dialog._refreshCleanupAbility();
                    }, function () {
                        mw.notify('Nie udało się usunąć nieużywanych referencji.', { type: 'error' });
                    });
                }, this);
            }
            return BibliographyDialog.super.prototype.getActionProcess.call(this, action);
        };
    }

    // =========================================================================
    //  Normalization Dialog (potwierdzenie zmian z porównaniem git-style)
    // =========================================================================
    var NormalizationDialog;
    function defineNormalizationDialog() {
        NormalizationDialog = function (config) {
            NormalizationDialog.super.call(this, config || {});
        };
        OO.inheritClass(NormalizationDialog, OO.ui.ProcessDialog);

        NormalizationDialog.static.name = 'normalizationDialog';
        NormalizationDialog.static.title = 'Normalizacja bibliografii';
        NormalizationDialog.static.size = 'larger';
        NormalizationDialog.static.actions = [
            { action: 'apply', label: 'Zatwierdź', flags: ['primary', 'progressive'] },
            { label: 'Anuluj', flags: ['safe', 'close'] }
        ];

        NormalizationDialog.prototype.initialize = function () {
            NormalizationDialog.super.prototype.initialize.apply(this, arguments);
            this.panel = new OO.ui.PanelLayout({ padded: true, expanded: false });
            this.$list = $('<div>');
            this.panel.$element.append(this.$list);
            this.$body.append(this.panel.$element);
        };

        NormalizationDialog.prototype.getBodyHeight = function () {
            if (this.$body && this.$body[0] && this.$body[0].scrollHeight) {
                return Math.min(this.$body[0].scrollHeight, 600);
            }
            return 400;
        };

        NormalizationDialog.prototype.getSetupProcess = function (data) {
            return NormalizationDialog.super.prototype.getSetupProcess.call(this, data)
                .next(function () {
                    this._applyFn = data.apply;
                    this._items = [];
                    this.$list.empty();

                    var self = this;
                    data.candidates.forEach(function (c) {
                        var cb = new OO.ui.CheckboxInputWidget({ selected: true });
                        var field = new OO.ui.FieldLayout(cb, {
                            label: bookLabel(c.article),
                            align: 'inline'
                        });

                        var oldText = stringifyTemplate(c.article._templateName || 'Cytuj książkę', c.article);
                        var effectiveSource = normalizedSourceBook(c.article, c.source);
                        var newText = stringifyTemplate(effectiveSource._templateName || 'Cytuj książkę', effectiveSource);
                        var diff = diffTokens(oldText, newText);

                        var lineStyles = {
                            'padding': '0.25em 0.5em',
                            'font-family': 'monospace',
                            'font-size': '0.9em',
                            'white-space': 'pre-wrap',
                            'word-break': 'break-word',
                            'border-radius': '2px',
                            'margin-top': '0.25em',
                            'color': 'var(--background-color-neutral-subtle,#f8f9fa)'
                        };
                        var $oldLine = $('<div>').css($.extend({}, lineStyles, { 'background-color': '#ffeef0' }));
                        diff.forEach(function (d) {
                            if (d.op === 'ins') return;
                            var $tok = $('<span>').text(d.token);
                            if (d.op === 'del') $tok.css({ 'background-color': '#fdb8c0', color: '#86181d' });
                            $oldLine.append($tok);
                        });

                        var $newLine = $('<div>').css($.extend({}, lineStyles, { 'background-color': '#e6ffed' }));
                        diff.forEach(function (d) {
                            if (d.op === 'del') return;
                            var $tok = $('<span>').text(d.token);
                            if (d.op === 'ins') $tok.css({ 'background-color': '#acf2bd', color: '#22863a' });
                            $newLine.append($tok);
                        });

                        var $row = $('<div>').css({
                            'border': '1px solid #c8ccd1',
                            'border-radius': '2px',
                            'padding': '0.75em',
                            'margin-bottom': '0.75em'
                        });
                        $row.append(field.$element, $oldLine, $newLine);
                        self.$list.append($row);
                        self._items.push({ checkbox: cb, candidate: c });
                    });
                }, this);
        };

        NormalizationDialog.prototype.getReadyProcess = function (data) {
            var dialog = this;
            return NormalizationDialog.super.prototype.getReadyProcess.call(this, data)
                .next(function () { dialog.updateSize(); });
        };

        NormalizationDialog.prototype.getActionProcess = function (action) {
            if (action === 'apply') {
                var selected = this._items
                    .filter(function (it) { return it.checkbox.isSelected(); })
                    .map(function (it) { return it.candidate; });
                var applyFn = this._applyFn;
                return new OO.ui.Process(function () {
                    if (applyFn) applyFn(selected);
                    this.close({ action: 'apply' });
                }, this);
            }
            return NormalizationDialog.super.prototype.getActionProcess.call(this, action);
        };
    }

    // =========================================================================
    //  Book selector — filtrowana lista książek wspólna dla dialogów
    //  wstawiających pojedynczą referencję (Odn i Przypis).
    // =========================================================================
    function BookSelector() {
        this.filterInput = new OO.ui.TextInputWidget({
            placeholder: 'Filtruj...',
            icon: 'search'
        });
        this.bookSelect = new OO.ui.RadioSelectWidget();
        this.bookSelect.$element.css({ 'max-height': '300px', 'overflow-y': 'auto' });
        this.filterInput.on('change', this._onFilterChange.bind(this));
        this._books = [];
        this._options = [];
    }

    BookSelector.prototype.setBooks = function (books) {
        this._books = books || [];
        var labels = bookOptionLabels(this._books);
        this.filterInput.setValue('');

        this._options = this._books.map(function (book, i) {
            // Autorzy rozdziałów nie są w etykiecie, ale mają być wyszukiwalni.
            var searchText = labels[i].toLowerCase();
            var chapterAuthors = chapterAuthorKeys(book).map(function (key) {
                return book[key].toLowerCase();
            });
            if (chapterAuthors.length) {
                searchText += ' ' + chapterAuthors.join(' ');
            }
            return {
                widget: new OO.ui.RadioOptionWidget({ data: i, label: labels[i] }),
                label: searchText
            };
        });

        this.bookSelect.clearItems();
        var widgets = this._options.map(function (o) { return o.widget; });
        this.bookSelect.addItems(widgets);
        if (widgets.length) {
            this.bookSelect.selectItem(widgets[0]);
        }
    };

    BookSelector.prototype.getSelectedBook = function () {
        var item = this.bookSelect.findSelectedItem();
        return item ? this._books[item.getData()] : null;
    };

    BookSelector.prototype.focus = function () {
        var input = this.filterInput;
        setTimeout(function () { input.focus(); }, 200);
    };

    // Zmiana wyboru — także ta wymuszona filtrowaniem — decyduje o tym, czy
    // okno pokazuje pole numeru strony.
    BookSelector.prototype.onSelect = function (handler) {
        this.bookSelect.on('select', handler);
    };

    BookSelector.prototype.appendTo = function ($element) {
        $element.append(
            new OO.ui.FieldLayout(this.filterInput, { label: 'Szukaj książki', align: 'top' }).$element,
            new OO.ui.FieldLayout(this.bookSelect, { label: 'Książka', align: 'top' }).$element
        );
    };

    BookSelector.prototype._onFilterChange = function (value) {
        var query = value.toLowerCase().trim();
        var firstVisible = null;
        var selectedItem = this.bookSelect.findSelectedItem();
        var selectedHidden = false;
        this._options.forEach(function (o) {
            var match = !query || o.label.indexOf(query) !== -1;
            o.widget.toggle(match);
            if (match && !firstVisible) {
                firstVisible = o.widget;
            }
            if (o.widget === selectedItem && !match) {
                selectedHidden = true;
            }
        });
        if (firstVisible && (!selectedItem || selectedHidden)) {
            this.bookSelect.selectItem(firstVisible);
        }
    };

    // =========================================================================
    //  Odn Dialog
    // =========================================================================
    var OdnDialog;
    function defineOdnDialog() {
        OdnDialog = function (config) {
            OdnDialog.super.call(this, config || {});
        };
        OO.inheritClass(OdnDialog, OO.ui.ProcessDialog);

        OdnDialog.static.name = 'odnDialog';
        OdnDialog.static.title = 'Wstaw odnośnik';
        OdnDialog.static.size = 'medium';
        OdnDialog.static.actions = [
            { action: 'insert', label: 'Wstaw', flags: ['primary', 'progressive'] },
            { label: 'Anuluj', flags: ['safe', 'close'] }
        ];

        OdnDialog.prototype.initialize = function () {
            OdnDialog.super.prototype.initialize.apply(this, arguments);
            var dialog = this;
            this.panel = new OO.ui.PanelLayout({ padded: true, expanded: false });
            this.selector = new BookSelector();
            this.pageInput = new OO.ui.TextInputWidget({ placeholder: 'Numer strony' });
            // Enter w numerze strony wstawia odnośnik — numer jest ostatnią
            // rzeczą do podania, więc nie trzeba już sięgać po przycisk.
            this.pageInput.on('enter', function () {
                dialog.executeAction('insert');
            });
            // Podprzypis ma dowolne `details`, więc obok pola stoi wybór
            // znaczenia wpisanej wartości: numer strony albo cała treść.
            this.detailsMode = new OO.ui.DropdownInputWidget({
                options: [
                    { data: DETAILS_PAGE, label: 'strona' },
                    { data: DETAILS_CUSTOM, label: 'własny' }
                ],
                value: DETAILS_PAGE
            });
            this.detailsMode.$element.css({ flex: '0 0 8em', 'margin-right': '0.5em' });
            this.pageInput.$element.css({ flex: '1 1 auto' });
            this.detailsMode.on('change', function () {
                dialog._updateDetailsMode();
            });

            var detailsRow = new OO.ui.Widget();
            detailsRow.$element.css({ display: 'flex', 'align-items': 'flex-start' });
            detailsRow.$element.append(this.detailsMode.$element, this.pageInput.$element);
            this.detailsField = new OO.ui.FieldLayout(detailsRow, { label: 'Strona', align: 'top' });

            this.selector.appendTo(this.panel.$element);
            this.panel.$element.append(this.detailsField.$element);
            this.$body.append(this.panel.$element);
        };

        // Wybór trybu ma sens tylko dla podprzypisów — {{odn}} przyjmuje
        // wyłącznie numer strony (parametr `s`).
        OdnDialog.prototype._updateDetailsMode = function () {
            var subRefs = loadSetting('podprzypisy', false);
            var custom = subRefs && this.detailsMode.getValue() === DETAILS_CUSTOM;
            this.detailsMode.$element.toggle(subRefs);
            this.detailsField.setLabel(custom ? 'Szczegóły' : 'Strona');
            this.pageInput.$input.attr(
                'placeholder',
                custom ? 'Treść przypisu, np. Rozdział 3' : 'Numer strony'
            );
        };

        OdnDialog.prototype.getSetupProcess = function (data) {
            return OdnDialog.super.prototype.getSetupProcess.call(this, data)
                .next(function () {
                    this._surface = data.surface;
                    this._fragment = data.fragment;
                    this.pageInput.setValue('');
                    this.detailsMode.setValue(DETAILS_PAGE);
                    this._updateDetailsMode();
                    this.selector.setBooks(data.books);
                }, this);
        };

        OdnDialog.prototype.getReadyProcess = function (data) {
            var dialog = this;
            return OdnDialog.super.prototype.getReadyProcess.call(this, data)
                .next(function () {
                    dialog.selector.focus();
                });
        };

        OdnDialog.prototype.getActionProcess = function (action) {
            if (action === 'insert') {
                var book = this.selector.getSelectedBook();
                if (!book) {
                    return new OO.ui.Process(function () {
                        return $.Deferred().reject(new OO.ui.Error('Wybierz książkę')).promise();
                    });
                }
                var value = this.pageInput.getValue();
                var mode = this.detailsMode.getValue();
                var fragment = this._fragment;
                return new OO.ui.Process(function () {
                    return insertAndClose(this, fragment, buildReferenceString(book, value, mode));
                }, this);
            }
            return OdnDialog.super.prototype.getActionProcess.call(this, action);
        };

        OdnDialog.prototype.getTeardownProcess = function (data) {
            return OdnDialog.super.prototype.getTeardownProcess.call(this, data)
                .first(function () {
                    this._savedEndPos = this._endPos;
                    this._endPos = null;
                }, this);
        };
    }

    // =========================================================================
    //  Inline Ref Dialog — cały szablon cytowania w <ref>, bez bibliografii
    // =========================================================================
    var InlineRefDialog;
    function defineInlineRefDialog() {
        InlineRefDialog = function (config) {
            InlineRefDialog.super.call(this, config || {});
        };
        OO.inheritClass(InlineRefDialog, OO.ui.ProcessDialog);

        InlineRefDialog.static.name = 'inlineRefDialog';
        InlineRefDialog.static.title = 'Wstaw przypis z książką';
        InlineRefDialog.static.size = 'medium';
        InlineRefDialog.static.actions = [
            { action: 'insert', label: 'Wstaw', flags: ['primary', 'progressive'] },
            { label: 'Anuluj', flags: ['safe', 'close'] }
        ];

        InlineRefDialog.prototype.initialize = function () {
            InlineRefDialog.super.prototype.initialize.apply(this, arguments);
            var dialog = this;
            this.panel = new OO.ui.PanelLayout({ padded: true, expanded: false });
            this.selector = new BookSelector();
            this.pageInput = new OO.ui.TextInputWidget({ placeholder: 'Numer strony' });
            this.pageField = new OO.ui.FieldLayout(this.pageInput, { label: 'Strona', align: 'top' });
            this.pageInput.on('enter', function () {
                dialog.executeAction('insert');
            });
            this.selector.onSelect(function () {
                dialog._updatePageField();
            });

            this.selector.appendTo(this.panel.$element);
            this.panel.$element.append(this.pageField.$element);
            this.$body.append(this.panel.$element);
        };

        // Pole strony ma sens tylko dla szablonów z mapy `pageParams` —
        // dla pozostałych nie ma dokąd wstawić numeru.
        InlineRefDialog.prototype._updatePageField = function () {
            var book = this.selector.getSelectedBook();
            var supported = !!(book && pageParam(book));
            if (!supported) {
                this.pageInput.setValue('');
            }
            this.pageField.toggle(supported);
            this.updateSize();
        };

        InlineRefDialog.prototype.getSetupProcess = function (data) {
            return InlineRefDialog.super.prototype.getSetupProcess.call(this, data)
                .next(function () {
                    this._surface = data.surface;
                    this._fragment = data.fragment;
                    this.pageInput.setValue('');
                    this.selector.setBooks(data.books);
                    this._updatePageField();
                }, this);
        };

        InlineRefDialog.prototype.getReadyProcess = function (data) {
            var dialog = this;
            return InlineRefDialog.super.prototype.getReadyProcess.call(this, data)
                .next(function () {
                    dialog.selector.focus();
                });
        };

        InlineRefDialog.prototype.getActionProcess = function (action) {
            if (action === 'insert') {
                var book = this.selector.getSelectedBook();
                if (!book) {
                    return new OO.ui.Process(function () {
                        return $.Deferred().reject(new OO.ui.Error('Wybierz książkę')).promise();
                    });
                }
                var ref = buildInlineRefString(book, this.pageInput.getValue().trim());
                var fragment = this._fragment;
                return new OO.ui.Process(function () {
                    return insertAndClose(this, fragment, ref);
                }, this);
            }
            return InlineRefDialog.super.prototype.getActionProcess.call(this, action);
        };

        InlineRefDialog.prototype.getTeardownProcess = function (data) {
            return InlineRefDialog.super.prototype.getTeardownProcess.call(this, data)
                .first(function () {
                    this._savedEndPos = this._endPos;
                    this._endPos = null;
                }, this);
        };
    }

    /* v8 ignore stop */

    // =========================================================================
    //  Content manipulation
    // =========================================================================
    function findEndOfArticlePos(source) {
        var lines = source.split('\n');
        var i = lines.length - 1;

        while (i >= 0 && lines[i].trim() === '') {
            i--;
        }
        var bottom = i;

        while (i >= 0) {
            var line = lines[i].trim();
            if (line === '' || /^\[\[:?Kategoria:/.test(line) || /^\{\{\w+/.test(line)) {
                i--;
            } else {
                break;
            }
        }

        var earliest = -1;
        if (i < bottom) {
            var footerStart = i + 1;
            earliest = footerStart === 0 ? 0 : lines.slice(0, footerStart).join('\n').length + 1;
        }

        var linkMatch = source.search(/^==\s*Linki zewnętrzne\s*==/m);
        if (linkMatch !== -1 && (earliest === -1 || linkMatch < earliest)) {
            earliest = linkMatch;
        }

        return earliest;
    }

    function findBibliography(source) {
        if (typeof source !== 'string') return null;
        var openRe = /(={2,3})\s*Bibliografia\s*\1\n/;
        var openMatch = openRe.exec(source);
        if (!openMatch) return null;
        var level = openMatch[1].length;
        var contentStart = openMatch.index + openMatch[0].length;
        // Sekcja kończy się przy nagłówku o takiej samej lub mniejszej głębokości
        // (mniej-lub-tyle samo `=`), albo na końcu źródła.
        var endRe = new RegExp('\\n={2,' + level + '}[^=]');
        var rest = source.slice(contentStart);
        var endMatch = endRe.exec(rest);
        var contentEnd = endMatch ? contentStart + endMatch.index : source.length;
        return {
            level: level,
            headerLine: openMatch[0],
            headerStart: openMatch.index,
            contentStart: contentStart,
            contentEnd: contentEnd,
            content: source.slice(contentStart, contentEnd)
        };
    }

    function detectInsertLevel(source) {
        // Tryb edycji sekcji: tekst zaczyna się od pojedynczego nagłówka
        // poziomu 2 (== Foo ==) i nie zawiera dalej innych nagłówków poziomu 2.
        // Wtedy nowe sekcje wstawiamy zagnieżdżone (===) wewnątrz tej sekcji.
        if (typeof source !== 'string') return 2;
        var leading = source.match(/^==\s*[^=\n][^\n]*?==\s*\n/);
        if (!leading) return 2;
        var afterLeading = source.slice(leading[0].length);
        if (/\n==\s*[^=]/.test(afterLeading)) return 2;
        return 3;
    }

    // Lista przypisów już jest, jeśli artykuł ma sekcję Przypisy albo sam
    // szablon/znacznik renderujący przypisy (bez nagłówka).
    function hasPrzypisy(source) {
        if (typeof source !== 'string') return false;
        return /^={2,3}\s*Przypisy\s*={2,3}\s*$/m.test(source) ||
            /\{\{\s*[Pp]rzypisy\b/.test(source) ||
            /<references\b/i.test(source);
    }

    function ensurePrzypisy(source) {
        if (hasPrzypisy(source)) return source;
        var bib = findBibliography(source);
        if (!bib) return source;
        var marker = bib.level === 3 ? '===' : '==';
        var przypisySection = marker + ' Przypisy ' + marker + '\n{{Przypisy}}\n';
        var before = source.slice(0, bib.headerStart).replace(/\s+$/, '');
        return before + '\n\n' + przypisySection + '\n' + source.slice(bib.headerStart);
    }

    // Rozdziel zawartość sekcji Bibliografia na: część po ostatnim wpisie `*`
    // (szablony nawigacyjne, kategorie itp.) oraz podsekcje `=== ... ===`.
    // Używane przy zapisie (zachowanie stopki) i przy migracji do podprzypisów.
    function splitBibliographyContent(content) {
        var subIdx = content.search(/^===/m);
        var mainContent = subIdx !== -1 ? content.slice(0, subIdx) : content;
        var subPart = subIdx !== -1 ? content.slice(subIdx) : '';

        var lines = mainContent.split('\n');
        var lastEntryIdx = -1;
        for (var i = 0; i < lines.length; i++) {
            if (/^\*/.test(lines[i])) {
                lastEntryIdx = i;
            }
        }

        var trailing = '';
        if (lastEntryIdx !== -1 && lastEntryIdx < lines.length - 1) {
            trailing = lines.slice(lastEntryIdx + 1).join('\n');
        } else if (lastEntryIdx === -1) {
            trailing = mainContent;
        }
        return { trailing: trailing, subPart: subPart };
    }

    function insertBibliographySection(source, bibEntries) {
        var bib = findBibliography(source);

        if (bib) {
            var split = splitBibliographyContent(bib.content);
            var trailing = split.trailing;
            var subPart = split.subPart;

            var newMain = bibEntries ? bibEntries + '\n' : '';

            return ensurePrzypisy(
                source.slice(0, bib.contentStart) + newMain + trailing + subPart + source.slice(bib.contentEnd)
            );
        }

        if (!bibEntries) return source;

        var insertLevel = detectInsertLevel(source);
        var marker = insertLevel === 3 ? '===' : '==';
        // Sekcję Przypisy dokłada ensurePrzypisy — tylko gdy artykuł jej nie ma.
        var section = marker + ' Bibliografia ' + marker + '\n' + bibEntries + '\n';
        var pos = findEndOfArticlePos(source);

        if (pos !== -1) {
            var before = source.slice(0, pos).replace(/\s+$/, '');
            var after = source.slice(pos).replace(/^\s+/, '');
            return ensurePrzypisy(before + '\n\n' + section + '\n' + after);
        }
        return ensurePrzypisy(source.trimEnd() + '\n\n' + section);
    }

    // Indeks za zamykającym "}}" szablonu zaczynającego się na pozycji `start`,
    // albo -1 gdy nawiasy się nie domykają. Zagnieżdżone szablony są liczone,
    // więc parametr może sam być szablonem.
    function templateEnd(text, start) {
        var depth = 0;
        for (var i = start; i < text.length - 1; i++) {
            if (text[i] === '{' && text[i + 1] === '{') {
                depth++;
                i++;
            } else if (text[i] === '}' && text[i + 1] === '}') {
                depth--;
                i++;
                if (depth === 0) {
                    return i + 1;
                }
            }
        }
        return -1;
    }

    function matchCytujTemplates(text) {
        var results = [];
        var re = /\{\{[Cc]ytuj\b/gi;
        var m;
        while ((m = re.exec(text)) !== null) {
            var end = templateEnd(text, m.index);
            if (end !== -1) {
                results.push(text.slice(m.index, end));
            }
        }
        return results;
    }

    function parseExistingBibliography(source) {
        var empty = { main: [], nested: [] };
        var bib = findBibliography(source);
        if (!bib) return empty;

        var content = bib.content;
        // Pod-sekcje (===) wewnątrz biblografii poziomu 2 traktujemy jako
        // zagnieżdżone źródła; przy poziomie 3 nie ma sensownego "zagnieżdżenia"
        // (sąsiednie === to już inna sekcja), więc całość trafia do main.
        var subContent = '';
        var mainContent = content;
        if (bib.level === 2) {
            var subIdx = content.search(/^===/m);
            if (subIdx !== -1) {
                mainContent = content.slice(0, subIdx);
                subContent = content.slice(subIdx);
            }
        }

        var mainEntries = matchCytujTemplates(mainContent).map(parseTemplate);
        var nestedEntries = matchCytujTemplates(subContent).map(parseTemplate);

        return { main: mainEntries, nested: nestedEntries };
    }

    /* v8 ignore start -- GUI content manipulation */
    function buildNewSourceForBooks(source, mainBooks) {
        if (loadSetting('podprzypisy', false)) {
            return insertReferencesSection(migrateOdnToSubRefs(source), mainBooks);
        }
        return insertBibliographySection(source, buildBibEntries(mainBooks));
    }

    function updateBibliography(surface, mainBooks) {
        return getPageWikitext(surface).then(function (source) {
            if (!source) return null;
            var newSource = buildNewSourceForBooks(source, mainBooks);
            if (newSource === source) return null;
            return replacePageWikitext(surface, newSource).then(function () {
                return newSource;
            });
        });
    }

    // W trybie wizualnym dokument to drzewo węzłów, nie tekst — wikitekst
    // trzeba najpierw zamienić na HTML Parsoida, a ten na dokument VE.
    // Tryb źródłowy przyjmuje tekst wprost.
    function isVisualMode(surface) {
        return !!surface && surface.getMode() === 'visual';
    }

    // Parsoid pakuje fragment w akapit. Przy wstawce w linii bierzemy jego
    // wnętrze, inaczej w tekście pojawiłby się nowy blok.
    function inlineRange(newDoc) {
        var children = newDoc.getDocumentNode().children.filter(function (node) {
            return node.getType() !== 'internalList';
        });
        return (children.length === 1 && children[0].canContainContent())
            ? children[0].getRange()
            : null;
    }

    // Dokument VE z HTML-a Parsoida. Odpowiednik
    // ve.ui.MWWikitextStringTransferHandler.static.createDocumentFromParsoidHtml,
    // ale bez przemapowania kluczy listy wewnętrznej: tamten tryb (wklejanie)
    // zmienia zajętą nazwę przypisu na "Nazwa2", a gadżet potrzebuje nazw
    // dokładnie takich, jakie zbudował — inaczej podprzypis
    // <ref name="X" details="…" /> wskazywałby na nieistniejący przypis.
    function documentFromParsoidHtml(html, targetDoc) {
        var htmlDoc = ve.createDocumentFromHtml(html);
        mw.libs.ve.stripRestbaseIds(htmlDoc);
        mw.libs.ve.stripParsoidFallbackIds(htmlDoc.body);
        var newDoc = ve.dm.converter.getModelFromDom(htmlDoc, {
            targetDoc: targetDoc.getHtmlDocument()
        });
        // Parsoid dokłada listę przypisów, gdy w tekście są przypisy bez
        // <references />. Taka lista powstaje ponownie przy wyświetlaniu,
        // więc nie wstawiamy jej do dokumentu.
        var data = newDoc.data.data;
        var scratch = new ve.dm.Surface(newDoc);
        for (var i = data.length - 1; i >= 0; i--) {
            if (ve.getProp(data[i], 'attributes', 'mw', 'autoGenerated')) {
                scratch.change(ve.dm.TransactionBuilder.static.newFromRemoval(
                    newDoc,
                    scratch.getDocument().getDocumentNode().getNodeFromOffset(i + 1).getOuterRange()
                ));
            }
        }
        newDoc.data.cloneElements(true);
        return newDoc;
    }

    // Wikitekst → dokument VE. Pusta odpowiedź API też jest błędem: wstawienie
    // pustego dokumentu skasowałoby treść artykułu.
    function parseWikitextToDocument(targetDoc, wikitext) {
        return $.when(ve.init.target.parseWikitextFragment(wikitext, false, targetDoc))
            .then(function (resp) {
                var content = resp && resp.visualeditor && resp.visualeditor.content;
                if (!resp || !resp.visualeditor || resp.visualeditor.result !== 'success' || !content) {
                    return $.Deferred().reject(resp).promise();
                }
                return documentFromParsoidHtml(content, targetDoc);
            });
    }

    // Klucz przypisu głównego: nowsze wersje Cite trzymają go w `mainListKey`
    // (razem z `mainListIndex`), starsze w `mainRefKey`.
    function subRefMainKey(node) {
        return node.getAttribute('mainListKey') || node.getAttribute('mainRefKey') || null;
    }

    // Podprzypis wstawiony jako osobny fragment wikitekstu przynosi własną
    // kopię pozycji przypisu głównego. Lista wewnętrzna wczytanego dokumentu
    // nie ma wypełnionego indeksu kluczy, więc VE nie rozpoznaje duplikatu
    // i dokłada pustą pozycję — podprzypis wskazuje na nią zamiast na
    // prawdziwy przypis. Okno przypisu pokazuje wtedy sam szczegół bez
    // cytowania, a lista przypisów nie łączy ich w parę (naprawiało to dopiero
    // przełączenie na kod źródłowy i z powrotem). Kierujemy `mainListIndex`
    // na pozycję istniejącego przypisu.
    function relinkSubReferences(surfaceModel) {
        var doc = surfaceModel.getDocument();
        var internalList = doc.getInternalList();
        var mains = {};
        var subRefs = [];
        // Zmiana atrybutu nie przesuwa pozycji, więc offsety zebrane teraz
        // zostają ważne po kolejnych transakcjach.
        doc.getDocumentNode().traverse(function (node) {
            if (node.getType() !== 'mwReference') return;
            var mainKey = subRefMainKey(node);
            var entry = {
                offset: node.getOuterRange().from,
                listIndex: node.getAttribute('listIndex'),
                contentsUsed: node.getAttribute('contentsUsed'),
                mainListIndex: node.getAttribute('mainListIndex')
            };
            if (mainKey) {
                entry.mainKey = mainKey;
                subRefs.push(entry);
            } else {
                mains[node.getAttribute('listKey')] = entry;
            }
        });

        function setAttributes(entry, attributes) {
            surfaceModel.change(ve.dm.TransactionBuilder.static.newFromAttributeChanges(
                doc, entry.offset, attributes
            ));
        }

        function holdsContent(entry) {
            var item = internalList.getItemNode(entry.listIndex);
            return !!(item && !item.getRange().isCollapsed());
        }

        subRefs.forEach(function (sub) {
            var main = mains[sub.mainKey];
            if (!main) return;
            if (sub.mainListIndex !== undefined && sub.mainListIndex !== main.listIndex) {
                setAttributes(sub, { mainListIndex: main.listIndex });
            }
            // Cite oddaje treść przypisu głównego pierwszemu węzłowi
            // w dokumencie, chyba że późniejszy deklaruje, że już ją trzyma
            // (`contentsUsed`). Podprzypis stoi w tekście przed sekcją
            // przypisów, więc bez tej flagi definicja wyskakuje z
            // <references> do podprzypisu:
            // <ref name="X" details="s. 12">{{Cytuj …}}</ref>, a w sekcji
            // zostaje puste <ref name="X" />.
            if (!main.contentsUsed && holdsContent(main)) {
                setAttributes(main, { contentsUsed: true });
                main.contentsUsed = true;
            }
        });
    }

    function insertWikitextVisual(fragment, wikitext) {
        return parseWikitextToDocument(fragment.getDocument(), wikitext)
            .then(function (newDoc) {
                var surfaceModel = fragment.getSurface();
                // Nawiasy wokół zmiany — całość to jeden krok cofnięcia.
                surfaceModel.breakpoint();
                fragment.insertDocument(newDoc, inlineRange(newDoc));
                relinkSubReferences(surfaceModel);
                // Bez tego wstawiony węzeł zostaje zaznaczony i VE otwiera
                // nad nim swoje menu kontekstowe.
                fragment.collapseToEnd().select();
                surfaceModel.breakpoint();
                return null;
            });
    }

    // Podmiana całej treści dokumentu. Usunięcie musi objąć metadane
    // (kategorie, {{SORTUJ}}, komentarze, znaczniki Parsoida): VE domyślnie
    // zachowuje je przy kasowaniu zakresu, a zostawione trafiają w środek
    // wstawianej treści. Wstawianie przerywa się wtedy wyjątkiem
    // "Cannot add a child to mwAlienMeta node" — po usuniętej treści,
    // więc artykuł zostaje pusty. Metadane wnosi nowy dokument.
    // Po podmianie całej treści stare pozycje już nie istnieją. Bez kursora
    // VE po zamknięciu okna ustawia się na początku dokumentu: zaznacza
    // "Wstaw akapit" nad artykułem i przewija widok. Wracamy więc możliwie
    // blisko miejsca, w którym kursor był.
    function restoreCursor(surfaceModel, offset) {
        var doc = surfaceModel.getDocument();
        var target = Math.max(0, Math.min(offset, doc.getDocumentRange().end));
        var nearest = doc.getNearestCursorOffset(target, -1);
        if (nearest === -1) {
            nearest = doc.getNearestCursorOffset(target, 1);
        }
        if (nearest === -1) {
            surfaceModel.setNullSelection();
            return;
        }
        surfaceModel.setLinearSelection(new ve.Range(nearest));
    }

    function replaceAllVisual(surfaceModel, wikitext) {
        var doc = surfaceModel.getDocument();
        var selection = surfaceModel.getSelection();
        var cursor = selection instanceof ve.dm.LinearSelection
            ? selection.getRange().start
            : 0;
        return parseWikitextToDocument(doc, wikitext).then(function (newDoc) {
            surfaceModel.breakpoint();
            surfaceModel.change(ve.dm.TransactionBuilder.static.newFromRemoval(
                doc, contentRange(surfaceModel), true
            ));
            // Zakres liczony ponownie — usunięcie przesunęło listę wewnętrzną.
            surfaceModel.getLinearFragment(contentRange(surfaceModel), true)
                .insertDocument(newDoc, null);
            relinkSubReferences(surfaceModel);
            restoreCursor(surfaceModel, cursor);
            surfaceModel.breakpoint();
            return null;
        });
    }

    // Zakres treści dokumentu bez listy wewnętrznej (treści przypisów),
    // którą VE utrzymuje sam.
    function contentRange(surfaceModel) {
        var doc = surfaceModel.getDocument();
        var listNode = doc.getInternalList().getListNode();
        var end = listNode
            ? listNode.getOuterRange().from
            : doc.getDocumentNode().getRange().end;
        return new ve.Range(0, end);
    }

    function replacePageWikitext(surface, newSource) {
        var surfaceModel = surface.getModel();
        if (isVisualMode(surface)) {
            return replaceAllVisual(surfaceModel, newSource);
        }
        var view = surface.getView();
        var $scrollable = view.$element.closest('.ve-ui-surface');
        var scrollTop = $scrollable.length ? $scrollable.scrollTop() : 0;
        var range = new ve.Range(1, surfaceModel.getDocument().data.getLength());
        if (codeMirror && codeMirror.isActive) {
            codeMirror.toggle(false);
            surfaceModel.getLinearFragment(range).insertContent(newSource);
            codeMirror.toggle(true);
        } else {
            surfaceModel.getLinearFragment(range).insertContent(newSource);
        }
        setTimeout(function () {
            if ($scrollable.length) {
                $scrollable.scrollTop(scrollTop);
            }
        }, 0);
        return $.Deferred().resolve(null).promise();
    }

    // Wstawia tekst w miejscu kursora (VE) i obiecuje pozycję końca wstawki —
    // dialog przywraca tam kursor po zamknięciu. W trybie wizualnym pozycji
    // nie ma, bo kursor ustawia sam fragment.
    function insertAtCursor(fragment, text) {
        if (isVisualMode(ve.init.target.getSurface())) {
            return insertWikitextVisual(fragment, text);
        }
        var endPos = fragment.getSelection().getRange().from + text.length;

        if (codeMirror && codeMirror.isActive) {
            codeMirror.toggle(false);
            fragment.insertContent(text);
            codeMirror.toggle(true);
        } else {
            fragment.insertContent(text);
        }

        return $.Deferred().resolve(endPos).promise();
    }

    // Wspólne zakończenie okien wstawiających. Okno zamyka się dopiero po
    // wstawieniu, bo w trybie wizualnym idzie po drodze zapytanie do API.
    function insertAndClose(dialog, fragment, text) {
        if (!fragment) {
            insertAtCursorWikiEditor(text);
            dialog.close({ action: 'insert' });
            return;
        }
        return insertAtCursor(fragment, text).then(function (endPos) {
            dialog._endPos = endPos;
            dialog.close({ action: 'insert' });
        }, function () {
            mw.notify('Nie udało się wstawić przypisu.', { type: 'error' });
        });
    }

    /* v8 ignore stop */

    // =========================================================================
    //  String builders
    // =========================================================================
    function buildOdnString(book, page) {
        var parts = ['{{odn'];
        var odnId = book.odn && book.odn.match(/\{\{odn\/id\|([^}]+)\}\}/);
        if (odnId) {
            var idParams = odnId[1].split('|');
            parts.push(idParams[0]);
            if (idParams[1]) {
                parts.push(idParams[1]);
            }
        } else if (book._positional) {
            book._positional.forEach(function (p) {
                parts.push(p);
            });
        } else {
            // Kotwica {{Cytuj książkę}} z `odn=tak` powstaje z nazwisk autorów
            // rozdziału, a dopiero w ich braku z nazwisk autorów tomu.
            var rNames = chapterAuthorKeys(book);
            var names = rNames.length ? rNames : volumeAuthorKeys(book);
            names.forEach(function (key) {
                parts.push(book[key]);
            });
            var year = book.rok || book.data || '';
            if (year) {
                var odnVal = book.odn || '';
                if (odnVal && odnVal !== 'tak' && /^[a-z]$/i.test(odnVal)) {
                    year += odnVal;
                }
                parts.push(year);
            }
        }
        if (page) {
            parts.push('s=' + page);
        }
        return parts.join('|') + '}}';
    }

    function buildBibEntries(books) {
        return books.map(function (book) {
            return '* ' + stringifyTemplate(book._templateName || 'Cytuj książkę', book);
        }).join('\n');
    }

    // =========================================================================
    //  Helpers
    // =========================================================================
    /* v8 ignore start -- GUI/API helpers */
    // W trybie źródłowym dokument VE jest tekstem; w wizualnym trzeba
    // poprosić API o serializację drzewa (wraz z niezapisanymi zmianami).
    function getPageWikitext(surface) {
        if (isVisualMode(surface)) {
            return $.when(ve.init.target.getWikitextFragment(
                surface.getModel().getDocument(), false
            ));
        }
        return $.Deferred().resolve(surface.getModel().getDom()).promise();
    }

    /* v8 ignore stop */

    // Autorzy rozdziału mają w {{Cytuj książkę}} sufiks " r" po numerze:
    // `nazwisko r`, `nazwisko2 r`, ... — numer jest w środku nazwy pola,
    // więc nie da się ich odsiać samym prefiksem.
    var CHAPTER_AUTHOR_RE = /^nazwisko\d* r$/;

    // Numer nazwiska w szablonie; pole bez numeru (`nazwisko`) jest pierwsze.
    function authorNumber(key) {
        var num = key.match(/^nazwisko(\d+)/);
        return num ? parseInt(num[1], 10) : 1;
    }

    function byAuthorNumber(a, b) {
        return authorNumber(a) - authorNumber(b);
    }

    // Nazwiska autorów rozdziału, w kolejności z szablonu.
    function chapterAuthorKeys(book) {
        return Object.keys(book).filter(function (key) {
            return CHAPTER_AUTHOR_RE.test(key);
        }).sort(byAuthorNumber);
    }

    // Nazwiska autorów/redaktorów całego tomu, w kolejności z szablonu.
    function volumeAuthorKeys(book) {
        return Object.keys(book).filter(function (key) {
            return key.indexOf('nazwisko') === 0 && !CHAPTER_AUTHOR_RE.test(key);
        }).sort(byAuthorNumber);
    }

    function cloneBook(book) {
        var copy = {};
        Object.keys(book).forEach(function (key) {
            copy[key] = book[key];
        });
        return copy;
    }

    function bookKey(book) {
        if (book._positional) {
            return book._positional.join('|').toLowerCase();
        }
        var author = (book.nazwisko || book.nazwisko1 || '').toLowerCase().trim();
        var year = (book.rok || '').trim();
        var title = (book.tytuł || '').toLowerCase().trim();
        return author + '|' + year + '|' + title;
    }

    // `bookKey` zbiera warianty jednej pozycji w grupę; `entryKey` rozróżnia
    // je w obrębie grupy, bo każdy rozdział jest osobnym wpisem bibliografii
    // i osobnym celem dla {{odn}}.
    function entryKey(book) {
        return bookKey(book) + '|' + (book['rozdział'] || '').toLowerCase().trim();
    }

    function stripLinks(text) {
        return text.replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2');
    }

    function bookLabel(book) {
        if (book.opis) {
            var opis = stripLinks(book.opis);
            if (book._positional && book._positional[0]) {
                return '[' + book._positional[0] + '] ' + opis;
            }
            return opis;
        }
        var author = book.nazwisko || book.nazwisko1 || book.autor || '';
        var title = book.tytuł || '';
        var year = book.rok || book.data || '';
        var parts = [];
        if (author) parts.push(author);
        if (year) parts.push('(' + year + ')');
        if (title) parts.push('— ' + title);
        return parts.join(' ') || 'Książka bez tytułu';
    }

    function sortKey(book) {
        if (book._positional) {
            return book._positional.join('|').toLowerCase();
        }
        // W bibliografii sortujemy po nazwisku redaktora/autora tomu (`nazwisko`),
        // a nie autora rozdziału (`nazwisko r`), żeby pozycja "Wimmer (red.)"
        // znalazła się przy literze W, nie przy autorze rozdziału.
        var nKeys = volumeAuthorKeys(book);
        if (!nKeys.length) {
            nKeys = chapterAuthorKeys(book);
        }
        var parts = nKeys.map(function (k) { return book[k]; });
        var year = book.rok || book.data || '';
        if (year) {
            parts.push(year);
        }
        // Litera rozróżniająca nie bierze udziału w sortowaniu — nadajemy ją
        // dopiero po ułożeniu wpisów, żeby szła a, b, c w dół listy. Rozdziały
        // tej samej książki rozstrzygamy ich tytułem.
        if (book['rozdział']) {
            parts.push(stripLinks(book['rozdział']));
        }
        return parts.join('|').toLowerCase();
    }

    function sortBooks(books) {
        return books.slice().sort(function (a, b) {
            return sortKey(a).localeCompare(sortKey(b), 'pl');
        });
    }

    var STORAGE_PREFIX = 'CitationHelper_';

    function loadSetting(key, defaultValue) {
        try {
            var raw = localStorage.getItem(STORAGE_PREFIX + key);
            if (raw === null) return defaultValue;
            return JSON.parse(raw);
        } catch (e) {
            return defaultValue;
        }
    }

    function saveSetting(key, value) {
        try {
            localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
        } catch (e) {
            // localStorage może być niedostępny (tryb prywatny, brak miejsca)
        }
    }

    // -------------------------------------------------------------------------
    //  Podprzypisy (sub-references) — natywna alternatywa dla {{odn|...}}
    // -------------------------------------------------------------------------
    function sanitizeRefName(s) {
        return String(s)
            .replace(/[^\p{L}\p{N}]+/gu, '_')
            .replace(/_+/g, '_')
            .replace(/^_+|_+$/g, '');
    }

    function authorSurnames(autor) {
        // Wyodrębnij nazwiska z pola `autor` (np. "Dawn Griffiths, Jan Kowalski"
        // → ["Griffiths", "Kowalski"]) — ostatni wyraz każdego autora.
        return stripLinks(String(autor))
            .split(/[,;]/)
            .map(function (a) {
                var words = a.trim().split(/\s+/).filter(Boolean);
                return words[words.length - 1] || '';
            })
            .filter(Boolean);
    }

    function refName(book) {
        if (book._positional) {
            return sanitizeRefName(book._positional.join('_'));
        }
        // Własna kotwica {{odn/id|...}} nadpisuje domyślny identyfikator — nazwa
        // referencji musi z niej wynikać, żeby definicja <ref name> zgadzała się
        // z użyciem generowanym z {{odn|...}} w treści (patrz migrateOdnToSubRefs).
        var odnId = book.odn && book.odn.match(/\{\{odn\/id\|([^}]+)\}\}/);
        if (odnId) {
            return sanitizeRefName(odnId[1].split('|').join('_'));
        }
        var nKeys = volumeAuthorKeys(book);
        if (!nKeys.length) {
            nKeys = chapterAuthorKeys(book);
        }
        var parts = nKeys.map(function (k) { return book[k]; });
        // Brak pól nazwisko/imię (np. tylko `autor`) — użyj nazwisk z `autor`,
        // inaczej nazwa zostałaby zbudowana z samego roku.
        if (!parts.length && book.autor) {
            parts = authorSurnames(book.autor);
        }
        var year = book.rok || book.data || '';
        if (year) {
            var odn = book.odn || '';
            if (odn && odn !== 'tak' && /^[a-z]$/i.test(odn)) {
                year += odn;
            }
            parts.push(year);
        }
        var name = sanitizeRefName(parts.join('_'));
        // Nazwa referencji nie może być pusta ani samą liczbą — MediaWiki
        // odrzuca czysto liczbowe nazwy <ref> ("Cite error"). Dodaj przedrostek.
        if (!name) {
            name = 'ref';
        } else if (/^\d+$/.test(name)) {
            name = 'ref_' + name;
        }
        return name;
    }

    // Znacznik podprzypisu. `loc` (lokalizacja z {{odn}}, np. tytuł rozdziału)
    // trafia do `details` bez przedrostka, przed numerem strony — w kolejności,
    // w jakiej wyświetla je szablon {{odn}}.
    function buildSubRefTag(name, page, loc) {
        var parts = [];
        if (loc) parts.push(loc);
        if (page) parts.push('s. ' + page);
        if (!parts.length) {
            return '<ref name="' + name + '" />';
        }
        // Cudzysłów zamknąłby atrybut, więc musi być encją.
        var details = parts.join(', ').replace(/"/g, '&quot;');
        return '<ref name="' + name + '" details="' + details + '" />';
    }

    function buildSubRefString(book, page, loc) {
        return buildSubRefTag(refName(book), page, loc);
    }

    // Szablon cytowania bez pól sterujących gadżetu: `odn` wiąże wpis
    // bibliografii z {{odn}}, `_refName` jest atrybutem znacznika <ref>.
    // Nazwa szablonu tak, jak zapisano ją w wikitekście: wielkość pierwszej
    // litery, podkreślenia i zwielokrotnione spacje nie mają znaczenia.
    function templateName(book) {
        var name = (book._templateName || DEFAULT_TEMPLATE)
            .replace(/_/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        return name.charAt(0).toUpperCase() + name.slice(1);
    }

    function pageParam(book) {
        var name = templateName(book);
        return Object.prototype.hasOwnProperty.call(pageParams, name) ? pageParams[name] : '';
    }

    function citationTemplate(book, page) {
        var tplName = book._templateName || DEFAULT_TEMPLATE;
        var clone = {};
        Object.keys(book).forEach(function (k) {
            if (k === 'odn' || k === '_refName') return;
            clone[k] = book[k];
        });
        var param = pageParam(book);
        if (page && param) {
            clone[param] = page;
        }
        return stringifyTemplate(tplName, clone);
    }

    function buildReferencesBlock(books) {
        var lines = books.map(function (book) {
            return '<ref name="' + refName(book) + '">' + citationTemplate(book) + '</ref>';
        });
        return '<references>\n' + lines.join('\n') + (lines.length ? '\n' : '') + '</references>';
    }

    // Samodzielny przypis: cały szablon w <ref>, bez nazwy i bez {{odn}}.
    function buildInlineRefString(book, page) {
        return '<ref>' + citationTemplate(book, page) + '</ref>';
    }

    function parseSubReferences(source) {
        if (typeof source !== 'string') return [];
        var blockRe = /<references\b[^>]*>([\s\S]*?)<\/references>/i;
        var blockMatch = source.match(blockRe);
        if (!blockMatch) return [];
        var content = blockMatch[1];
        var refRe = /<ref\b[^>]*\bname\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/ref>/gi;
        var books = [];
        var m;
        while ((m = refRe.exec(content)) !== null) {
            var name = m[1];
            var inner = m[2];
            matchCytujTemplates(inner).forEach(function (tpl) {
                var book = parseTemplate(tpl);
                book._refName = name;
                books.push(book);
            });
        }
        return books;
    }

    function removeBibliographySection(source) {
        var bib = findBibliography(source);
        if (!bib) return source;
        // Usuń nagłówek i wpisy bibliografii, ale zachowaj treść po nich
        // (szablony nawigacyjne, kategorie, podsekcje) — inaczej migracja
        // do podprzypisów zjadłaby stopkę artykułu.
        var split = splitBibliographyContent(bib.content);
        var preserved = (split.trailing + split.subPart).replace(/^\s+|\s+$/g, '');
        var before = source.slice(0, bib.headerStart).replace(/\s+$/, '');
        var after = source.slice(bib.contentEnd).replace(/^\s+|\s+$/g, '');
        var tail = '';
        if (preserved) tail += '\n\n' + preserved;
        if (after) tail += '\n\n' + after;
        return before + tail + '\n';
    }

    function insertReferencesSection(source, books) {
        var lines = books.map(function (book) {
            var tplName = book._templateName || 'Cytuj książkę';
            var clone = {};
            Object.keys(book).forEach(function (k) {
                if (k === 'odn' || k === '_refName') return;
                clone[k] = book[k];
            });
            return '<ref name="' + refName(book) + '">' + stringifyTemplate(tplName, clone) + '</ref>';
        });
        var block = '<references>\n' + lines.join('\n') + (lines.length ? '\n' : '') + '</references>';

        // Najpierw zdejmij ewentualną starą sekcję Bibliografia (migracja z odn).
        source = removeBibliographySection(source);

        // 1) Istniejący blok <references>...</references>.
        var blockRe = /<references\b[^/>]*>[\s\S]*?<\/references>/i;
        if (blockRe.test(source)) {
            return source.replace(blockRe, block);
        }
        // 2) Samo-zamykające <references />.
        var selfClosingRe = /<references\b[^/>]*\/>/i;
        if (selfClosingRe.test(source)) {
            return source.replace(selfClosingRe, block);
        }
        // 3) Szablon {{Przypisy}}.
        var przypTplRe = /\{\{[Pp]rzypisy\s*\}\}/;
        if (przypTplRe.test(source)) {
            return source.replace(przypTplRe, block);
        }
        // 4) Sekcja Przypisy bez {{Przypisy}}/referencji — wstaw blok w środku.
        var sectionRe = /(={2,3})\s*Przypisy\s*\1\n/;
        var sectionMatch = sectionRe.exec(source);
        if (sectionMatch) {
            var contentStart = sectionMatch.index + sectionMatch[0].length;
            var endRe = new RegExp('\\n={2,' + sectionMatch[1].length + '}[^=]');
            var rest = source.slice(contentStart);
            var endMatch = endRe.exec(rest);
            var contentEnd = endMatch ? contentStart + endMatch.index : source.length;
            return source.slice(0, contentStart) + block + '\n' + source.slice(contentEnd);
        }
        // 5) Brak sekcji — utwórz nową == Przypisy ==.
        var insertLevel = detectInsertLevel(source);
        var marker = insertLevel === 3 ? '===' : '==';
        var section = marker + ' Przypisy ' + marker + '\n' + block + '\n';
        var pos = findEndOfArticlePos(source);
        if (pos !== -1) {
            var head = source.slice(0, pos).replace(/\s+$/, '');
            var tail = source.slice(pos).replace(/^\s+/, '');
            return head + '\n\n' + section + '\n' + tail;
        }
        return source.replace(/\s+$/, '') + '\n\n' + section;
    }

    function findUnusedRefNames(source) {
        if (typeof source !== 'string') return [];
        var blockRe = /<references\b[^>]*>([\s\S]*?)<\/references>/i;
        var blockMatch = source.match(blockRe);
        if (!blockMatch) return [];
        var bodyOnly = source.slice(0, blockMatch.index) + source.slice(blockMatch.index + blockMatch[0].length);
        var used = {};
        var useRe = /<ref\b[^>]*\bname\s*=\s*"([^"]+)"/gi;
        var m;
        while ((m = useRe.exec(bodyOnly)) !== null) {
            used[m[1]] = true;
        }
        var unused = [];
        var defRe = /<ref\b[^>]*\bname\s*=\s*"([^"]+)"[^>]*>[\s\S]*?<\/ref>/gi;
        while ((m = defRe.exec(blockMatch[1])) !== null) {
            if (!used[m[1]]) unused.push(m[1]);
        }
        return unused;
    }

    function removeUnusedReferences(source) {
        if (typeof source !== 'string') return source;
        var unused = findUnusedRefNames(source);
        if (!unused.length) return source;
        var unusedSet = {};
        unused.forEach(function (n) { unusedSet[n] = true; });

        var blockRe = /<references\b[^>]*>([\s\S]*?)<\/references>/i;
        var blockMatch = source.match(blockRe);
        var refRe = /<ref\b[^>]*\bname\s*=\s*"([^"]+)"[^>]*>[\s\S]*?<\/ref>\s*/gi;
        var newContent = blockMatch[1].replace(refRe, function (full, name) {
            return unusedSet[name] ? '' : full;
        });
        newContent = newContent.replace(/\n{3,}/g, '\n\n');

        var fullOpen = blockMatch[0].slice(0, blockMatch[0].indexOf('>') + 1);
        var newBlock = fullOpen + newContent + '</references>';
        return source.slice(0, blockMatch.index) + newBlock + source.slice(blockMatch.index + blockMatch[0].length);
    }

    // -------------------------------------------------------------------------
    //  Normalizacja: porównaj książkę w artykule z odpowiednikiem ze strony
    //  źródłowej i pozwól użytkownikowi wymienić zawartość szablonu.
    // -------------------------------------------------------------------------
    function normalizationMatchKey(book) {
        // Refname (nazwisko + rok) sam nie wystarcza: warianty rozdziałów dzielą
        // ten sam refname, więc musimy uwzględnić `rozdział`, żeby nie skleić
        // wszystkich rozdziałów do jednej (ostatniej) wersji ze źródła.
        return refName(book) + '|' + (book['rozdział'] || '');
    }

    function findNormalizationCandidates(articleBooks, sourceBooks) {
        if (!articleBooks || !sourceBooks) return [];
        var bySourceKey = {};
        sourceBooks.forEach(function (sb) {
            bySourceKey[normalizationMatchKey(sb)] = sb;
        });
        var pairs = [];
        articleBooks.forEach(function (ab) {
            var src = bySourceKey[normalizationMatchKey(ab)];
            if (!src) return;
            // Porównaj formy serializowane (bez metadanych odn / _refName);
            // jeśli różne -> kandydat do normalizacji.
            var aText = stringifyTemplate(ab._templateName || 'Cytuj książkę', ab);
            var sText = stringifyTemplate(src._templateName || 'Cytuj książkę', src);
            if (normalizeForCompare(aText) !== normalizeForCompare(sText)) {
                pairs.push({ article: ab, source: src });
            }
        });
        return pairs;
    }

    function normalizeForCompare(tplText) {
        // Pomijamy parametry odn = tak / odn = a / odn = {{odn/id|...}},
        // bo to metadane "odn-mode" — nie chcemy traktować ich obecności
        // (lub braku) jako różnicy wymagającej normalizacji.
        return tplText.replace(/\s*\|odn=[^|}]*/g, '');
    }

    function tokenize(s) {
        return String(s).match(/\w+|[^\w\s]+|\s+/g) || [];
    }

    function diffTokens(oldStr, newStr) {
        var a = tokenize(oldStr);
        var b = tokenize(newStr);
        var m = a.length, n = b.length;
        // Tablica LCS — krótkie szablony (do ~kilkuset tokenów) → O(m*n) jest OK.
        var dp = [];
        for (var i = 0; i <= m; i++) dp.push(new Array(n + 1).fill(0));
        for (i = 1; i <= m; i++) {
            for (var j = 1; j <= n; j++) {
                dp[i][j] = a[i - 1] === b[j - 1]
                    ? dp[i - 1][j - 1] + 1
                    : Math.max(dp[i - 1][j], dp[i][j - 1]);
            }
        }
        var result = [];
        i = m; j = n;
        while (i > 0 || j > 0) {
            if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
                result.unshift({ token: a[i - 1], op: 'eq' });
                i--; j--;
            } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
                result.unshift({ token: b[j - 1], op: 'ins' });
                j--;
            } else {
                result.unshift({ token: a[i - 1], op: 'del' });
                i--;
            }
        }
        return result;
    }

    function normalizedSourceBook(article, source) {
        var book = {};
        Object.keys(source).forEach(function (k) { book[k] = source[k]; });
        if (article.odn !== undefined && book.odn === undefined) {
            // Artykuł używa trybu odn (odn=tak), źródło nie — zachowaj flagę.
            book.odn = article.odn;
        } else if (article.odn === undefined && book.odn !== undefined) {
            // Artykuł używa sub-ref (brak odn), źródło ma odn=tak — usuń.
            delete book.odn;
        }
        return book;
    }

    function applyNormalizations(source, normalizations) {
        if (typeof source !== 'string' || !normalizations || !normalizations.length) {
            return source;
        }
        var result = source;
        normalizations.forEach(function (n) {
            var oldText = stringifyTemplate(n.article._templateName || 'Cytuj książkę', n.article);
            var sourceBook = normalizedSourceBook(n.article, n.source);
            var newText = stringifyTemplate(sourceBook._templateName || 'Cytuj książkę', sourceBook);
            result = result.split(oldText).join(newText);
        });
        return result;
    }

    // Zamienia każde {{odn|...}} w tekście na wynik `fn(full, paramsStr)`.
    // Koniec szablonu wyznaczają zliczane nawiasy, więc parametr może zawierać
    // szablon (np. loc = {{small|Rozdział 3}}). {{odn/id|...}} to inny szablon —
    // kotwica we wpisie bibliografii — i nie jest dopasowywany.
    function replaceOdnTemplates(text, fn) {
        var re = /\{\{odn\s*(?=[|}])/g;
        var result = '';
        var last = 0;
        var m;
        while ((m = re.exec(text)) !== null) {
            var end = templateEnd(text, m.index);
            if (end === -1) continue;
            var paramsStr = text.slice(m.index + m[0].length, end - 2);
            result += text.slice(last, m.index) + fn(text.slice(m.index, end), paramsStr);
            last = end;
            re.lastIndex = end;
        }
        return result + text.slice(last);
    }

    function parseOdnParams(paramsStr) {
        var positional = [];
        var named = {};
        splitTemplateParams(paramsStr.replace(/^\|/, '')).forEach(function (p) {
            var eq = p.indexOf('=');
            if (eq === -1) {
                positional.push(p.trim());
            } else {
                named[p.slice(0, eq).trim()] = p.slice(eq + 1).trim();
            }
        });
        return { positional: positional, named: named };
    }

    function findOdnUsages(source) {
        if (typeof source !== 'string') return {};
        var bib = findBibliography(source);
        var body = bib
            ? source.slice(0, bib.headerStart) + source.slice(bib.contentEnd)
            : source;
        var used = {};
        replaceOdnTemplates(body, function (full, paramsStr) {
            var name = sanitizeRefName(parseOdnParams(paramsStr).positional.join('_'));
            if (name) used[name] = true;
            return full;
        });
        return used;
    }

    function findUnusedBibliographyBooks(source) {
        if (typeof source !== 'string') return [];
        var bib = parseExistingBibliography(source);
        if (!bib.main.length) return [];
        var used = findOdnUsages(source);
        return bib.main.filter(function (book) { return !used[refName(book)]; });
    }

    function removeUnusedBibliographyEntries(source) {
        if (typeof source !== 'string') return source;
        var bib = findBibliography(source);
        if (!bib) return source;
        var used = findOdnUsages(source);

        var keptLines = bib.content.split('\n').filter(function (line) {
            var trimmed = line.replace(/^\s+/, '');
            if (!trimmed.startsWith('*')) return true;
            var tplText = trimmed.replace(/^\*\s*/, '');
            var matches = matchCytujTemplates(tplText);
            if (!matches.length) return true;
            var book = parseTemplate(matches[0]);
            return !!used[refName(book)];
        });
        var newContent = keptLines.join('\n').replace(/\n{3,}/g, '\n\n');
        if (newContent === bib.content) return source;
        return source.slice(0, bib.contentStart) + newContent + source.slice(bib.contentEnd);
    }

    function migrateOdnToSubRefs(source) {
        if (typeof source !== 'string') return source;
        return replaceOdnTemplates(source, function (full, paramsStr) {
            var params = parseOdnParams(paramsStr);
            var name = sanitizeRefName(params.positional.join('_'));
            if (!name) return full; // nic do migracji
            return buildSubRefTag(name, params.named.s, params.named.loc);
        });
    }

    function findDifferingFields(books) {
        var allKeys = {};
        books.forEach(function (book) {
            Object.keys(book).forEach(function (key) {
                if (key !== '_templateName' && key !== '_positional') {
                    allKeys[key] = true;
                }
            });
        });
        var differing = [];
        Object.keys(allKeys).forEach(function (key) {
            var first = books[0][key] || '';
            for (var i = 1; i < books.length; i++) {
                if ((books[i][key] || '') !== first) {
                    differing.push(key);
                    break;
                }
            }
        });
        return differing;
    }

    function variantLabel(book, differingFields) {
        if (book['rozdział']) {
            var label = stripLinks(book['rozdział']);
            if (label.length > 60) label = label.slice(0, 57) + '...';
            var authors = chapterAuthorKeys(book).map(function (key) {
                return book[key];
            });
            if (authors.length) {
                label += ' (' + authors.join(', ') + ')';
            }
            return label;
        }
        var parts = [];
        differingFields.forEach(function (field) {
            if (book[field] && !field.startsWith('_')) {
                parts.push(stripLinks(String(book[field])));
            }
        });
        return parts.join(', ') || 'Wariant';
    }

    // Etykiety płaskiej listy książek: warianty tej samej pozycji (ten sam
    // bookKey, np. różne rozdziały) dostają dopisek, żeby dało się je odróżnić.
    function bookOptionLabels(books) {
        var groups = {};
        books.forEach(function (book) {
            var key = bookKey(book);
            if (!groups[key]) groups[key] = [];
            groups[key].push(book);
        });
        return books.map(function (book) {
            var group = groups[bookKey(book)];
            var label = bookLabel(book);
            if (group.length < 2) return label;
            return label + ' — ' + variantLabel(book, findDifferingFields(group));
        });
    }

    function findMatchingVariant(existing, variants, differingFields) {
        for (var i = 0; i < variants.length; i++) {
            var match = true;
            for (var j = 0; j < differingFields.length; j++) {
                var field = differingFields[j];
                if ((existing[field] || '').trim().toLowerCase() !== (variants[i][field] || '').trim().toLowerCase()) {
                    match = false;
                    break;
                }
            }
            if (match) return i;
        }
        return -1;
    }

    function parseTemplate(code) {
        var result = {};
        var positional = [];
        var nameMatch = code.match(/^\{\{\s*([^|]+?)\s*\|/);
        if (nameMatch) {
            result._templateName = nameMatch[1].trim();
        }
        var inner = code.replace(/^\{\{[^|]+\|/, '').replace(/\}\}$/, '');
        splitTemplateParams(inner).forEach(function (str) {
            var m = str.match(/\s*(.+?)\s*=\s*([\s\S]*)/);
            if (m) {
                result[m[1]] = m[2].trim();
            } else if (str.trim()) {
                positional.push(str.trim());
            }
        });
        if (positional.length) {
            result._positional = positional;
        }
        return result;
    }

    function splitTemplateParams(inner) {
        var params = [];
        var depth = 0;
        var current = '';
        for (var i = 0; i < inner.length; i++) {
            var ch = inner[i];
            if (ch === '{' || ch === '[') depth++;
            else if (ch === '}' || ch === ']') depth--;
            if (ch === '|' && depth === 0) {
                params.push(current);
                current = '';
            } else {
                current += ch;
            }
        }
        if (current) params.push(current);
        return params;
    }

    function stringifyTemplate(name, data) {
        var positional = data._positional || [];
        var named = Object.entries(data)
            .filter(function (entry) {
                return entry[0].charAt(0) !== '_';
            })
            .map(function (entry) {
                return entry[0] + '=' + entry[1];
            });
        var allParams = positional.concat(named);
        if (!allParams.length) {
            return '{{' + name + '}}';
        }
        return '{{' + name + ' |' + allParams.join(' |') + '}}';
    }

    /* v8 ignore start -- API/network */
    function getBibliography(page) {
        return api.get({
            action: 'query',
            prop: 'revisions',
            rvprop: 'content',
            titles: page
        }).then(function (data) {
            try {
                var code = data.query.pages[0].revisions[0].content;
                var books = matchCytujTemplates(code);
                log('[citation] Cytuj w brudnopisie (' + page + '): ' + books.length);
                if (!books.length) return [];
                return books.map(parseTemplate);
            } catch (e) {
                return [];
            }
        });
    }

    function initAPI() {
        api = new mw.Api({
            parameters: {
                format: 'json',
                formatversion: 2,
                errorformat: 'html',
                errorlang: mw.config.get('wgUserLanguage'),
                errorsuselocal: true
            }
        });
    }
    /* v8 ignore stop */

    // =========================================================================
    //  Odn validation & duplicate detection
    // =========================================================================
    function ensureOdn(book) {
        var odn = book.odn || '';
        if (!odn) {
            book.odn = 'tak';
        }
        return book;
    }

    function fixMissingOdn(books) {
        var count = 0;
        var result = books.map(function (book) {
            var odn = book.odn || '';
            if (!odn) {
                ensureOdn(book);
                count++;
            }
            return book;
        });
        return { books: result, count: count };
    }

    var ODN_LETTERS = 'abcdefghijklmnopqrstuvwxyz';

    function odnLetter(book) {
        var odn = book.odn || '';
        return /^[a-z]$/i.test(odn) ? odn.toLowerCase() : '';
    }

    function hasCustomOdn(book) {
        return /\{\{odn\/id\|/.test(book.odn || '');
    }

    // Tożsamość kotwicy, którą {{Cytuj książkę}} tworzy z `odn`: nazwiska
    // autorów rozdziału (a w ich braku autorów tomu) plus rok — bez litery
    // rozróżniającej. Dwa wpisy o tym samym kluczu dają w artykule ten sam
    // identyfikator, więc {{odn}} nie wie, na który wskazać. Rozdział nie
    // wchodzi do kotwicy, dlatego sam w sobie wpisów nie rozróżnia.
    function odnKey(book) {
        if (book._positional) {
            return book._positional.join('|').toLowerCase();
        }
        var odnId = book.odn && book.odn.match(/\{\{odn\/id\|([^}]+)\}\}/);
        if (odnId) {
            return odnId[1].toLowerCase();
        }
        var nKeys = chapterAuthorKeys(book);
        if (!nKeys.length) {
            nKeys = volumeAuthorKeys(book);
        }
        var parts = nKeys.map(function (key) { return book[key]; });
        var year = book.rok || book.data || '';
        if (year) {
            parts.push(year);
        }
        return parts.join('|').toLowerCase();
    }

    // Nadaje `odn=a`, `odn=b`, ... wpisom, które dzielą kotwicę. Litery już
    // obecne zostają nietknięte, bo artykuł odwołuje się do nich w treści.
    function assignOdnLetters(books) {
        var groups = {};
        books.forEach(function (book) {
            if (hasCustomOdn(book)) return;
            var key = odnKey(book);
            if (!key) return;
            if (!groups[key]) groups[key] = [];
            groups[key].push(book);
        });

        Object.keys(groups).forEach(function (key) {
            var group = groups[key];
            if (group.length < 2) return;

            var taken = {};
            group.forEach(function (book) {
                var letter = odnLetter(book);
                if (letter) taken[letter] = true;
            });

            var next = 0;
            group.forEach(function (book) {
                if (odnLetter(book)) return;
                while (next < ODN_LETTERS.length && taken[ODN_LETTERS[next]]) {
                    next++;
                }
                // Po wyczerpaniu liter wpis zostaje z `odn=tak`; o kolizji
                // mówi wtedy ostrzeżenie o duplikatach.
                if (next >= ODN_LETTERS.length) return;
                book.odn = ODN_LETTERS[next];
                taken[ODN_LETTERS[next]] = true;
            });
        });

        return books;
    }

    // Pola rozróżniające warianty tej samej pozycji. `odn` jest pomijany —
    // to jego wartość przenosimy — a `rozdział` dokładany zawsze, żeby
    // litera nie trafiła na inny rozdział tej samej książki.
    function variantFields(books, existing) {
        var fields = findDifferingFields(books).filter(function (field) {
            return field !== 'odn';
        });
        var hasChapter = (existing && existing['rozdział']) || books.some(function (book) {
            return !!book['rozdział'];
        });
        if (hasChapter && fields.indexOf('rozdział') === -1) {
            fields.push('rozdział');
        }
        return fields;
    }

    // Litera rozróżniająca należy do artykułu, nie do strony źródłowej (tam
    // wszystkie wpisy mają `odn=tak`). Przy ponownym zapisie bibliografii
    // trzeba ją przenieść z wpisu w artykule na wybrany wpis źródłowy,
    // inaczej {{odn|Dudek|2024b}} w treści przestanie trafiać w bibliografię.
    function carryOverOdnLetters(books, existingBooks) {
        if (!existingBooks || !existingBooks.length) return books;

        var groups = {};
        books.forEach(function (book) {
            var key = bookKey(book);
            if (!groups[key]) groups[key] = [];
            groups[key].push(book);
        });

        existingBooks.forEach(function (existing) {
            if (!odnLetter(existing) && !hasCustomOdn(existing)) return;
            var group = groups[bookKey(existing)];
            if (!group) return;
            var idx = findMatchingVariant(existing, group, variantFields(group, existing));
            if (idx !== -1) {
                group[idx].odn = existing.odn;
            }
        });

        return books;
    }

    function findDuplicateBooks(books) {
        var groups = {};
        books.forEach(function (book) {
            var key = bookKey(book);
            if (!groups[key]) groups[key] = [];
            groups[key].push(book);
        });

        var duplicates = [];
        Object.keys(groups).forEach(function (key) {
            var group = groups[key];
            if (group.length < 2) return;

            var undistinguished = group.filter(function (book) {
                if (book.rozdział) return false;
                var odn = book.odn || '';
                if (/^[a-z]$/i.test(odn)) return false;
                if (/\{\{odn\/id\|/.test(odn)) return false;
                return true;
            });

            if (undistinguished.length >= 2) {
                duplicates.push({
                    key: key,
                    label: bookLabel(undistinguished[0]),
                    count: undistinguished.length
                });
            }
        });

        return duplicates;
    }

    function buildOdnNotification(articleCount, sourceCount) {
        if (!articleCount && !sourceCount) return null;

        var rules = new Intl.PluralRules('pl-PL');
        function pluralBrakujace(n) {
            var cat = rules.select(n);
            return cat === 'many' ? 'brakujących' : 'brakujące';
        }

        var parts = [];
        if (articleCount) {
            parts.push('(' + articleCount + ') ' + pluralBrakujace(articleCount) + ' odn = tak w artykule');
        }
        if (sourceCount) {
            parts.push('(' + sourceCount + ') ' + pluralBrakujace(sourceCount) + ' odn = tak ze strony źródłowej');
        }

        return 'Dodano ' + parts.join(' oraz ') + '.';
    }

    // Potwierdzenie zapisu — bez niego nie widać, czy okno coś zmieniło.
    function buildSaveNotification(count, subRefs) {
        var forms = { one: 'pozycja', few: 'pozycje' };
        var plural = forms[new Intl.PluralRules('pl-PL').select(count)] || 'pozycji';
        var what = subRefs ? 'przypisy główne' : 'bibliografię';
        return 'Zaktualizowano ' + what + ': ' + count + ' ' + plural + '.';
    }

    // =========================================================================
    //  Public API (revealing module pattern)
    // =========================================================================
    window.citationHelper = citationHelper;
    citationHelper.api = {
        matchCytujTemplates: matchCytujTemplates,
        parseTemplate: parseTemplate,
        splitTemplateParams: splitTemplateParams,
        parseExistingBibliography: parseExistingBibliography,
        buildOdnString: buildOdnString,
        buildBibEntries: buildBibEntries,
        stringifyTemplate: stringifyTemplate,
        insertBibliographySection: insertBibliographySection,
        ensurePrzypisy: ensurePrzypisy,
        findBibliography: findBibliography,
        detectInsertLevel: detectInsertLevel,
        findEndOfArticlePos: findEndOfArticlePos,
        bookKey: bookKey,
        entryKey: entryKey,
        readAllBibliography: readAllBibliography,
        bookLabel: bookLabel,
        stripLinks: stripLinks,
        findDifferingFields: findDifferingFields,
        variantLabel: variantLabel,
        bookOptionLabels: bookOptionLabels,
        findMatchingVariant: findMatchingVariant,
        ensureOdn: ensureOdn,
        fixMissingOdn: fixMissingOdn,
        odnKey: odnKey,
        assignOdnLetters: assignOdnLetters,
        carryOverOdnLetters: carryOverOdnLetters,
        findDuplicateBooks: findDuplicateBooks,
        buildOdnNotification: buildOdnNotification,
        buildSaveNotification: buildSaveNotification,
        sortKey: sortKey,
        sortBooks: sortBooks,
        loadSetting: loadSetting,
        saveSetting: saveSetting,
        refName: refName,
        buildSubRefString: buildSubRefString,
        buildReferenceString: buildReferenceString,
        buildInlineRefString: buildInlineRefString,
        pageParam: pageParam,
        buildReferencesBlock: buildReferencesBlock,
        parseSubReferences: parseSubReferences,
        insertReferencesSection: insertReferencesSection,
        migrateOdnToSubRefs: migrateOdnToSubRefs,
        removeUnusedReferences: removeUnusedReferences,
        findUnusedRefNames: findUnusedRefNames,
        findOdnUsages: findOdnUsages,
        findUnusedBibliographyBooks: findUnusedBibliographyBooks,
        removeUnusedBibliographyEntries: removeUnusedBibliographyEntries,
        findNormalizationCandidates: findNormalizationCandidates,
        tokenize: tokenize,
        diffTokens: diffTokens,
        applyNormalizations: applyNormalizations
    };

    registerEditorHooks();
})();
