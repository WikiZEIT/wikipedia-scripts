/*
 * Skrypt dodaje link w menu bocznym na stronie specjalnej do kopiowania listy
 * Wikipedystów do monitorowania
 *
 * @author: [[:pl:User:Jcubic]]
 * @date: 2026-12-13 12:30:06+0100
 */
(() => {
    const options = {
        'wszystkie edycje': { item: '{{Lista edycji |%user% |limit=10}}', separator: '\n' },
        'edycje w przestrzeni głównej': { item: '{{Lista edycji |%user% |limit=10 |główna=tak}}', separator: '\n' },
        'nowe artykuły': { item: '{{Lista edycji |%user% |limit=10 |nowe=tak |główna=tak}}', separator: '\n' },
        'ciągi znaków': { item: "'%user%'", separator: ',\n' },
        'zwykła lista': { item: '%user%', separator: ', ' }
    };

    let windowManager;
    let dialog;

    $.when(mw.loader.using(['mediawiki.util', 'oojs-ui-windows']), $.ready).then(() => {
        defineCopyDialog();
        const node = mw.util.addPortletLink('p-tb', '#', 'Kopiuj wikipedystów', 't-copy-nowych');
        $(node).on('click', 'a', openDialog);
    });

    function unique(array) {
        return [...new Set(array)];
    }

    function username(a) {
        let page;
        if (a.classList.contains('new')) {
            page = JSON.parse(a.dataset.mwI18n).title.params[0];
        } else {
            page = a.title;
        }
        return page.replace(/^.+:([^/]+).*/, '$1');
    }

    function get_users() {
        const sel = window.getSelection();
        if (sel.isCollapsed) return;

        const range = sel.getRangeAt(0);
        const container = document.createElement('div');
        container.appendChild(range.cloneContents());

        const has_tables = container.querySelectorAll('table').length > 0;
        let selector;
        if (has_tables) {
            selector = 'table a[title*="Wikipedysta:"], table a[title*="Wikipedystka:"]';
        } else {
            selector = 'a[title*="Wikipedysta:"], a[title*="Wikipedystka:"]';
        }

        const links = container.querySelectorAll(selector);
        return unique([...links].map(a => username(a)));
    }

    function buildText(option, users) {
        return users.map(user => option.item.replace(/%user%/g, user)).join(option.separator);
    }

    function openDialog(e) {
        e.preventDefault();
        const users = get_users();
        if (!users || users.length === 0) return;

        if (!windowManager) {
            windowManager = new OO.ui.WindowManager();
            $(document.body).append(windowManager.$element);
            dialog = new CopyDialog();
            windowManager.addWindows([dialog]);
        }
        windowManager.openWindow(dialog, { users });
    }

    let CopyDialog;
    function defineCopyDialog() {
        CopyDialog = function (config) {
            CopyDialog.super.call(this, config || {});
        };
        OO.inheritClass(CopyDialog, OO.ui.ProcessDialog);

        CopyDialog.static.name = 'copyUsersDialog';
        CopyDialog.static.title = 'Kopiuj nowych';
        CopyDialog.static.actions = [
            { action: 'copy', label: 'Kopiuj', flags: ['primary', 'progressive'] },
            { label: 'Anuluj', flags: ['safe', 'close'] }
        ];

        CopyDialog.prototype.initialize = function () {
            CopyDialog.super.prototype.initialize.apply(this, arguments);
            this.panel = new OO.ui.PanelLayout({ padded: true, expanded: false });
            this.select = new OO.ui.RadioSelectWidget({
                items: Object.keys(options).map(label => new OO.ui.RadioOptionWidget({ data: label, label }))
            });
            this.panel.$element.append(this.select.$element);
            this.$body.append(this.panel.$element);
        };

        CopyDialog.prototype.getSetupProcess = function (data) {
            return CopyDialog.super.prototype.getSetupProcess.call(this, data)
                .next(function () {
                    this._users = data.users;
                    this.select.selectItem(this.select.findFirstSelectableItem());
                }, this);
        };

        CopyDialog.prototype.getActionProcess = function (action) {
            if (action === 'copy') {
                const dialog = this;
                return new OO.ui.Process(function () {
                    const item = dialog.select.findSelectedItem();
                    if (!item) {
                        return $.Deferred().reject(new OO.ui.Error('Wybierz format')).promise();
                    }
                    const option = options[item.getData()];
                    const text = buildText(option, dialog._users);
                    return navigator.clipboard.writeText(text).then(function () {
                        dialog.close({ action: 'copy' });
                        mw.notify(`Skopiowano ${dialog._users.length} wikipedystów/ek`);
                    });
                });
            }
            return CopyDialog.super.prototype.getActionProcess.call(this, action);
        };
    }
})();
