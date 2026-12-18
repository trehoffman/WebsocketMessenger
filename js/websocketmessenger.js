function WebsocketMessenger(options) {
    var me = this;
    options = options || {};

    me.MAX_ENTRIES = options.maxEntries || 1000;
    me.MAX_SENT_HISTORY = 50;
    me.FILTER_DELAY = 150;
    me.SCROLL_EDGE_SLACK = 8;      // px from the newest edge that still counts as "watching live"

    me.CONNECTION_STRING = null;
    me.websocket = null;
    me.elements = {
        connectForm: document.querySelector('form.connect-form'),
        input: document.querySelector('input.connection-string'),
        datalist: document.querySelector('#connectionstringhistory'),
        button: document.querySelector('button.open'),
        status: document.querySelector('.status'),
        filterText: document.querySelector('input.filter-text'),
        count: document.querySelector('.count'),
        clear: document.querySelector('button.clear'),
        pause: document.querySelector('button.pause'),
        sortOrder: document.querySelector('select.sort-order'),
        sound: document.querySelector('button.sound'),
        jumpToNew: document.querySelector('button.jump-to-new'),
        container: document.querySelector('.middle-section'),
        log: document.querySelector('.log'),
        emptyState: document.querySelector('.empty-state'),
        notice: document.querySelector('.notice'),
        sendForm: document.querySelector('form.send-form'),
        message: document.querySelector('.message'),
        send: document.querySelector('button.send')
    };

    me.connection_string_history = [];
    me.sent_history = [];
    me.sent_history_index = -1;
    me.sent_history_draft = '';
    me.entries = [];               // oldest first: { el, kind, message, search, formatted, collapsed }
    me.entryByElement = new WeakMap();
    me.filter_text = '';
    me.filterTimer = null;
    me.noticeTimer = null;
    me.paused = false;
    me.order = 'asc';              // 'asc': newest at bottom, 'desc': newest at top
    me.unread = [];                // entries that arrived while out of view
    me.slideAnimations = new Set(); // in-flight slide-in animations
    me.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    me.soundOn = true;
    me.audio = null;               // AudioContext, created on first user interaction
    me.lastSoundAt = {};           // per-sound timestamps, to thin out bursts

    me.init = function() {
        me.connection_string_history = me.loadList('connection_string_history');
        me.sent_history = me.loadList('sent_history');
        me.putConnectionStringHistory();
        me.setStatus('closed');
        me.setOrder(localStorage.getItem('sort_order') === 'desc' ? 'desc' : 'asc');
        me.setSoundOn(localStorage.getItem('sound_on') !== 'false');

        me.elements.sound.addEventListener('click', function() {
            me.setSoundOn(!me.soundOn);
            try {
                localStorage.setItem('sound_on', String(me.soundOn));
            } catch (err) {
                console.error(err);
            }
            if (me.soundOn) {
                me.playSound('sent');   // a quick preview so you know it's on
            }
        });

        // browsers only allow audio after the user interacts with the page
        ['pointerdown', 'keydown'].forEach(function(type) {
            document.addEventListener(type, me.unlockAudio, { capture: true });
        });
        me.updateCount();

        me.elements.connectForm.addEventListener('submit', function(e) {
            e.preventDefault();
            if (me.isActive()) {
                me.closeWebsocket();
                return;
            }
            var uri = me.elements.input.value.trim();
            if (uri.length === 0) {
                me.showNotice('Enter a connection string, e.g. ws://localhost:8080');
                me.elements.input.focus();
                return;
            }
            me.CONNECTION_STRING = uri;
            me.openWebsocket();
        });

        me.elements.sendForm.addEventListener('submit', function(e) {
            e.preventDefault();
            me.send();
        });

        me.elements.message.addEventListener('keydown', me.onMessageKeydown);

        me.elements.log.addEventListener('click', function(e) {
            var listitem = e.target.closest('li');
            var entry = listitem && me.entryByElement.get(listitem);
            if (!entry) {
                return;
            }
            var button = e.target.closest('button');
            if (button && button.classList.contains('copy')) {
                me.copyToClipboard(entry.message, button);
            } else if (button && button.classList.contains('toggle')) {
                me.setCollapsed(entry, !entry.collapsed);
            } else if (entry.collapsed && e.target.closest('.message-area')) {
                // clicking a preview expands it
                me.setCollapsed(entry, false);
            }
        });

        me.elements.filterText.addEventListener('input', function(e) {
            clearTimeout(me.filterTimer);
            me.filterTimer = setTimeout(function() {
                me.filter_text = e.target.value.trim().toLowerCase();
                me.filter();
            }, me.FILTER_DELAY);
        });

        me.elements.clear.addEventListener('click', me.clearLog);

        me.elements.pause.addEventListener('click', function() {
            me.setPaused(!me.paused);
        });

        me.elements.jumpToNew.addEventListener('click', me.jumpToNewest);

        me.elements.sortOrder.addEventListener('change', function(e) {
            me.setOrder(e.target.value);
            try {
                localStorage.setItem('sort_order', me.order);
            } catch (err) {
                console.error(err);
            }
        });

        me.elements.container.addEventListener('scroll', function() {
            var atEdge = me.isAtNewestEdge();
            // entries still sliding in would push the reader's view around
            if (!atEdge) {
                me.finishSlides();
            }
            // reaching the newest messages while live means they have been seen
            if (!me.paused && me.unread.length > 0 && atEdge) {
                me.clearUnread();
            }
        }, { passive: true });

        // try to gracefully close websocket before page is unloaded
        window.addEventListener('beforeunload', function() {
            if (me.websocket) {
                me.websocket.close();
            }
        });
    };

    // ---- sending ----

    me.send = function() {
        var message = me.elements.message.value;
        if (message.trim().length === 0) {
            return;
        }
        if (!me.websocket || me.websocket.readyState !== WebSocket.OPEN) {
            me.showNotice('Not connected. Open a connection first.');
            me.elements.input.focus();
            return;
        }

        me.websocket.send(message);
        me.log(message, 'out');
        me.playSound('sent');
        me.rememberSent(message);
        me.elements.message.value = '';
        me.elements.message.focus();
        if (!me.paused) {
            me.jumpToNewest();
        }
    };

    me.onMessageKeydown = function(e) {
        var textarea = me.elements.message;

        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            me.send();
            return;
        }

        var atStart = textarea.selectionStart === 0 && textarea.selectionEnd === 0;
        var atEnd = textarea.selectionStart === textarea.value.length;

        if (e.key === 'ArrowUp' && atStart && me.sent_history.length > 0) {
            e.preventDefault();
            if (me.sent_history_index === -1) {
                me.sent_history_draft = textarea.value;
            }
            me.sent_history_index = Math.min(me.sent_history_index + 1, me.sent_history.length - 1);
            textarea.value = me.sent_history[me.sent_history_index];
            textarea.setSelectionRange(0, 0);
        } else if (e.key === 'ArrowDown' && atEnd && me.sent_history_index > -1) {
            e.preventDefault();
            me.sent_history_index--;
            textarea.value = me.sent_history_index === -1
                ? me.sent_history_draft
                : me.sent_history[me.sent_history_index];
            textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        }
    };

    me.rememberSent = function(message) {
        if (me.sent_history[0] !== message) {
            me.sent_history.unshift(message);
            me.sent_history.length = Math.min(me.sent_history.length, me.MAX_SENT_HISTORY);
            me.saveList('sent_history', me.sent_history);
        }
        me.sent_history_index = -1;
        me.sent_history_draft = '';
    };

    // ---- clipboard ----

    me.copyToClipboard = function(message, button) {
        var done = function() {
            if (!button) {
                return;
            }
            button.textContent = 'Copied!';
            setTimeout(function() { button.textContent = 'Copy'; }, 1200);
        };

        if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(message).then(done, function(err) {
                console.error(err);
                me.showNotice('Could not copy to clipboard.');
            });
            return;
        }

        // fallback for non-secure contexts
        var dummy = document.createElement('textarea');
        dummy.value = message;
        dummy.style.position = 'fixed';
        dummy.style.opacity = '0';
        document.body.appendChild(dummy);
        dummy.select();
        try {
            document.execCommand('copy');
            done();
        } catch (err) {
            console.error(err);
            me.showNotice('Could not copy to clipboard.');
        }
        document.body.removeChild(dummy);
    };

    // ---- persistence ----

    me.loadList = function(key) {
        try {
            var value = JSON.parse(localStorage.getItem(key) || '[]');
            return Array.isArray(value) ? value : [];
        } catch (err) {
            console.error(err);
            return [];
        }
    };

    me.saveList = function(key, list) {
        try {
            localStorage.setItem(key, JSON.stringify(list));
        } catch (err) {
            console.error(err);
        }
    };

    me.putConnectionStringHistory = function() {
        var fragment = document.createDocumentFragment();
        me.connection_string_history.forEach(function(connection_string) {
            var option = document.createElement('option');
            option.value = connection_string;
            fragment.appendChild(option);
        });
        me.elements.datalist.replaceChildren(fragment);

        if (!me.elements.input.value && me.connection_string_history.length > 0) {
            me.elements.input.value = me.connection_string_history[0];
        }
    };

    me.addConnectionString = function(connection_string) {
        me.connection_string_history = me.connection_string_history.filter(function(cs) {
            return cs !== connection_string;
        });
        me.connection_string_history.unshift(connection_string);
        me.connection_string_history.length = Math.min(me.connection_string_history.length, 20);
        me.saveList('connection_string_history', me.connection_string_history);
        me.putConnectionStringHistory();
    };

    // ---- log ----

    me.pad = function(n, width) {
        return String(n).padStart(width || 2, '0');
    };

    me.formatTime = function(date) {
        return me.pad(date.getHours()) + ':' + me.pad(date.getMinutes()) + ':'
            + me.pad(date.getSeconds()) + '.' + me.pad(date.getMilliseconds(), 3);
    };

    me.formatMessage = function(message) {
        var first = message.trimStart().charAt(0);
        if (first !== '{' && first !== '[') {
            return message;
        }
        try {
            return JSON.stringify(JSON.parse(message), null, 2);
        } catch (err) {
            return message;
        }
    };

    // one-line text for the collapsed preview; only looks at the start of large messages
    me.previewText = function(message) {
        return message.slice(0, 2000).replace(/\s+/g, ' ').trim().slice(0, 1000);
    };

    me.formatSize = function(message) {
        var bytes = new Blob([message]).size;
        if (bytes < 1024) {
            return bytes + ' B';
        }
        if (bytes < 1024 * 1024) {
            return (bytes / 1024).toFixed(1) + ' KB';
        }
        return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    };

    // messages start collapsed; the full, pretty-printed text is only built when expanded
    me.setCollapsed = function(entry, collapsed) {
        var pre = entry.el.querySelector('.message-area');
        var toggle = entry.el.querySelector('.toggle');
        if (!pre) {
            return;
        }
        if (!collapsed && entry.formatted === null) {
            entry.formatted = me.formatMessage(entry.message);
        }
        entry.collapsed = collapsed;
        entry.el.classList.toggle('collapsed', collapsed);
        pre.textContent = collapsed ? me.previewText(entry.message) : entry.formatted;
        pre.title = collapsed ? 'Click to expand' : '';
        toggle.setAttribute('aria-expanded', String(!collapsed));
        toggle.setAttribute('aria-label', collapsed ? 'Expand message' : 'Collapse message');
    };

    // kind: 'in' | 'out' | 'system' | 'error'
    me.log = function(message, kind) {
        kind = kind || 'system';
        var timestamp = new Date();
        var isSystem = kind === 'system' || kind === 'error';

        var li = document.createElement('li');
        li.className = 'entry entry--' + kind + (kind === 'error' ? ' entry--system' : '');

        var header = document.createElement('div');
        header.className = 'entry-header';
        li.appendChild(header);

        if (!isSystem) {
            var toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'toggle';
            header.appendChild(toggle);
        }

        var dir = document.createElement('span');
        dir.className = 'dir';
        dir.textContent = { 'in': '↓ received', out: '↑ sent', system: '•', error: '!' }[kind];
        header.appendChild(dir);

        var time = document.createElement('time');
        time.dateTime = timestamp.toISOString();
        time.title = timestamp.toString();
        time.textContent = me.formatTime(timestamp);
        header.appendChild(time);

        if (isSystem) {
            var text = document.createElement('span');
            text.className = 'system-text';
            text.textContent = message;
            header.appendChild(text);
        } else {
            var size = document.createElement('span');
            size.className = 'size';
            size.textContent = me.formatSize(message);
            header.appendChild(size);

            var copy = document.createElement('button');
            copy.type = 'button';
            copy.className = 'copy';
            copy.textContent = 'Copy';
            header.appendChild(copy);

            var pre = document.createElement('pre');
            pre.className = 'message-area';
            li.appendChild(pre);
        }

        var entry = {
            el: li,
            kind: kind,
            message: message,
            search: message.toLowerCase(),
            formatted: null,
            collapsed: false
        };
        me.entries.push(entry);
        me.entryByElement.set(li, entry);
        me.setCollapsed(entry, true);
        me.applyFilter(entry);

        // When paused or scrolled away from the newest messages, keep the reader's
        // place: anything added or removed above the view shifts the scroll position
        // by the same amount. Otherwise follow the newest messages.
        var container = me.elements.container;
        var holdPlace = me.paused || !me.isAtNewestEdge();
        if (holdPlace) {
            me.finishSlides();
        }
        var visible = !li.classList.contains('hidden');

        var scrollHeight = container.scrollHeight;
        if (me.order === 'asc') {
            me.elements.log.append(li);
        } else {
            me.elements.log.prepend(li);
            if (holdPlace) {
                container.scrollTop += container.scrollHeight - scrollHeight;
            }
        }

        // drop the oldest entries; in 'asc' order they sit above the view
        scrollHeight = container.scrollHeight;
        while (me.entries.length > me.MAX_ENTRIES) {
            var oldest = me.entries.shift();
            oldest.el.remove();
            var unreadIndex = me.unread.indexOf(oldest);
            if (unreadIndex !== -1) {
                me.unread.splice(unreadIndex, 1);
            }
        }
        if (holdPlace && me.order === 'asc') {
            container.scrollTop -= scrollHeight - container.scrollHeight;
        }

        if (holdPlace) {
            if (visible) {
                li.classList.add('entry--unread');
                me.unread.push(entry);
            }
            me.updateJumpButton();
        } else {
            me.scrollToNewest();
            if (visible) {
                me.animateIn(li);
            }
        }

        me.updateCount();
    };

    me.clearLog = function() {
        me.entries = [];
        me.entryByElement = new WeakMap();
        me.elements.log.replaceChildren();
        me.unread = [];
        me.updateJumpButton();
        me.updateCount();
    };

    // ---- scrolling / pause ----

    me.isAtNewestEdge = function() {
        var c = me.elements.container;
        if (me.order === 'asc') {
            return c.scrollHeight - c.scrollTop - c.clientHeight <= me.SCROLL_EDGE_SLACK;
        }
        return c.scrollTop <= me.SCROLL_EDGE_SLACK;
    };

    me.scrollToNewest = function() {
        var c = me.elements.container;
        c.scrollTop = me.order === 'asc' ? c.scrollHeight : 0;
    };

    me.setOrder = function(order) {
        me.order = order === 'desc' ? 'desc' : 'asc';
        me.elements.sortOrder.value = me.order;
        me.elements.container.classList.toggle('order-asc', me.order === 'asc');
        me.elements.container.classList.toggle('order-desc', me.order === 'desc');

        // rebuild the list in the new order (entries is oldest first)
        me.finishSlides();
        var fragment = document.createDocumentFragment();
        var list = me.order === 'asc' ? me.entries : me.entries.slice().reverse();
        list.forEach(function(entry) {
            fragment.appendChild(entry.el);
        });
        me.elements.log.replaceChildren(fragment);
        me.jumpToNewest();
    };

    // bring the new entry in gently and briefly highlight it. With newest at top it
    // slides open so the list doesn't jump; with newest at bottom it rises into place.
    me.animateIn = function(li) {
        if (me.reducedMotion.matches || document.hidden) {
            return;
        }
        if (me.order === 'desc') {
            var height = li.offsetHeight;
            var slide = li.animate([
                { height: '0px', marginBottom: '0px', opacity: 0, overflow: 'hidden' },
                { height: height + 'px', marginBottom: '6px', opacity: 1, overflow: 'hidden' }
            ], { duration: 200, easing: 'ease-out' });
            me.slideAnimations.add(slide);
            slide.onfinish = slide.oncancel = function() {
                me.slideAnimations.delete(slide);
            };
        }
        li.classList.add('entry--new');
        setTimeout(function() {
            li.classList.remove('entry--new');
        }, 1600);
    };

    me.finishSlides = function() {
        me.slideAnimations.forEach(function(slide) {
            slide.finish();
        });
    };

    me.setPaused = function(paused) {
        me.paused = paused;
        if (paused) {
            me.finishSlides();
        }
        me.elements.pause.textContent = paused ? 'Resume' : 'Pause';
        me.elements.pause.setAttribute('aria-pressed', String(paused));
        me.elements.pause.classList.toggle('active', paused);
        if (!paused && me.isAtNewestEdge()) {
            me.clearUnread();
        }
    };

    me.jumpToNewest = function() {
        me.setPaused(false);
        me.scrollToNewest();
        me.clearUnread();
    };

    me.clearUnread = function() {
        me.unread.forEach(function(entry) {
            entry.el.classList.remove('entry--unread');
        });
        me.unread = [];
        me.updateJumpButton();
    };

    me.updateJumpButton = function() {
        var n = me.unread.length;
        var arrow = me.order === 'asc' ? '↓ ' : '↑ ';
        me.elements.jumpToNew.textContent = arrow + n + ' new message' + (n === 1 ? '' : 's');
        me.elements.jumpToNew.classList.toggle('hidden', n === 0);
    };

    me.applyFilter = function(entry) {
        var visible = me.filter_text.length === 0 || entry.search.includes(me.filter_text);
        entry.el.classList.toggle('hidden', !visible);
        return visible;
    };

    me.filter = function() {
        me.entries.forEach(me.applyFilter);
        me.updateCount();
    };

    me.updateCount = function() {
        var total = me.entries.length;
        var text = total + (total === 1 ? ' entry' : ' entries');
        if (me.filter_text.length > 0) {
            var shown = me.entries.filter(function(entry) {
                return !entry.el.classList.contains('hidden');
            }).length;
            text = shown + ' of ' + text;
        }
        me.elements.count.textContent = text;
        me.elements.emptyState.classList.toggle('hidden', total > 0);
        me.elements.clear.disabled = total === 0;
    };

    // ---- status / notices ----

    me.STATUS_LABELS = {
        connecting: 'Connecting…',
        open: 'Connected',
        closing: 'Closing…',
        closed: 'Disconnected',
        error: 'Error'
    };

    me.setStatus = function(state) {
        me.elements.status.dataset.state = state;
        me.elements.status.textContent = me.STATUS_LABELS[state];
        var active = state === 'connecting' || state === 'open';
        me.elements.button.textContent = active ? 'Close' : 'Open';
        me.elements.button.classList.toggle('primary', !active);
        me.elements.button.disabled = state === 'closing';
        me.elements.input.readOnly = active;
        me.elements.send.disabled = state !== 'open';
    };

    me.showNotice = function(text) {
        var notice = me.elements.notice;
        notice.textContent = text;
        notice.hidden = false;
        clearTimeout(me.noticeTimer);
        me.noticeTimer = setTimeout(function() { notice.hidden = true; }, 4000);
    };

    me.hideNotice = function() {
        clearTimeout(me.noticeTimer);
        me.elements.notice.hidden = true;
    };

    // ---- sounds ----

    // each sound is a short sequence of tones: [frequency Hz, start s, length s]
    me.SOUNDS = {
        received:  { wave: 'sine',     gain: 0.12, notes: [[660, 0, 0.07], [880, 0.06, 0.09]] },
        sent:      { wave: 'sine',     gain: 0.10, notes: [[880, 0, 0.06], [660, 0.05, 0.08]] },
        connected: { wave: 'sine',     gain: 0.12, notes: [[523, 0, 0.1], [659, 0.09, 0.1], [784, 0.18, 0.16]] },
        closed:    { wave: 'sine',     gain: 0.12, notes: [[523, 0, 0.12], [392, 0.11, 0.2]] },
        error:     { wave: 'triangle', gain: 0.18, notes: [[220, 0, 0.12], [196, 0.15, 0.22]] }
    };
    me.SOUND_MIN_GAP = { received: 150, sent: 80 }; // ms; fast streams don't become a buzz

    me.setSoundOn = function(on) {
        me.soundOn = on;
        me.elements.sound.textContent = on ? '🔔' : '🔕';
        me.elements.sound.title = on ? 'Sounds on (click to mute)' : 'Sounds off (click to unmute)';
        me.elements.sound.setAttribute('aria-pressed', String(on));
    };

    me.unlockAudio = function() {
        var AudioContext = window.AudioContext || window.webkitAudioContext;
        if (!AudioContext) {
            return;
        }
        if (!me.audio) {
            me.audio = new AudioContext();
        }
        if (me.audio.state === 'suspended') {
            me.audio.resume();
        }
    };

    me.playSound = function(name) {
        var sound = me.SOUNDS[name];
        if (!me.soundOn || !sound || !me.audio || me.audio.state !== 'running') {
            return;
        }
        var now = performance.now();
        if (now - (me.lastSoundAt[name] || 0) < (me.SOUND_MIN_GAP[name] || 0)) {
            return;
        }
        me.lastSoundAt[name] = now;

        var ctx = me.audio;
        var start = ctx.currentTime + 0.01;
        sound.notes.forEach(function(note) {
            var osc = ctx.createOscillator();
            var gain = ctx.createGain();
            var t = start + note[1];
            var length = note[2];
            osc.type = sound.wave;
            osc.frequency.value = note[0];
            // quick fade in/out so the tones don't click
            gain.gain.setValueAtTime(0.0001, t);
            gain.gain.exponentialRampToValueAtTime(sound.gain, t + 0.01);
            gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
            osc.connect(gain).connect(ctx.destination);
            osc.start(t);
            osc.stop(t + length + 0.02);
        });
    };

    // ---- websocket ----

    me.isActive = function() {
        return !!me.websocket && me.websocket.readyState <= WebSocket.OPEN;
    };

    me.openWebsocket = function() {
        var uri = me.CONNECTION_STRING;
        var ws;
        try {
            ws = new WebSocket(uri);
        } catch (err) {
            console.error(err);
            me.showNotice('Invalid connection string: ' + err.message);
            me.log('Could not connect to ' + uri + ': ' + err.message, 'error');
            me.setStatus('error');
            return;
        }
        ws.binaryType = 'arraybuffer';
        me.websocket = ws;
        me.hideNotice();
        me.setStatus('connecting');
        me.log('Connecting to ' + uri);

        // events from a replaced socket must not change the current status
        var current = function() { return ws === me.websocket; };

        ws.onopen = function() {
            me.log('Connected to ' + uri);
            me.playSound('connected');
            me.addConnectionString(uri);
            if (current()) {
                me.setStatus('open');
                me.elements.message.focus();
            }
        };

        ws.onclose = function(e) {
            var detail = 'code ' + e.code + (e.reason ? ', ' + e.reason : '');
            me.log('Connection to ' + uri + ' closed (' + detail + ')', e.wasClean ? 'system' : 'error');
            // an error event is always followed by close, so the error sound plays here once
            me.playSound(e.wasClean ? 'closed' : 'error');
            if (current()) {
                // keep an error status visible instead of overwriting it
                me.setStatus(me.elements.status.dataset.state === 'error' ? 'error' : 'closed');
                me.elements.input.focus();
            }
        };

        ws.onerror = function(e) {
            console.error('websocket error', e);
            me.log('Connection error on ' + uri, 'error');
            if (current()) {
                me.setStatus('error');
                me.showNotice('Connection error. Check the URL and that the server is running.');
            }
        };

        ws.onmessage = function(e) {
            var data = e.data;
            if (typeof data !== 'string') {
                data = '[binary data: ' + data.byteLength + ' bytes]';
            }
            me.log(data, 'in');
            me.playSound('received');
        };
    };

    me.closeWebsocket = function() {
        if (!me.isActive()) {
            return;
        }
        me.setStatus('closing');
        me.websocket.close(1000, 'closed by user');
    };

    me.init();
}
