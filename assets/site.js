(() => {
  'use strict';
  const $ = (query, root = document) => root.querySelector(query);
  const all = (query, root = document) => [...root.querySelectorAll(query)];
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const behavior = () => motion.matches ? 'instant' : 'smooth';
  const pressed = (button, on) => button.setAttribute('aria-pressed', String(on));
  const bar = $('.topbar');
  const menu = $('.menu');
  const mobile = window.matchMedia('(max-width: 860px)');
  const hero = $('.hero');
  const outlineLinks = all('#nav a[href^="#"], .contents a[href^="#"]');
  const sections = outlineLinks.map(link => $(link.hash));
  document.documentElement.classList.add('enhanced');

  function toggleMenu(open) {
    menu.setAttribute('aria-expanded', String(open));
    bar.classList.toggle('expanded', open);
  }
  menu.addEventListener('click', event => {
    const open = !bar.classList.contains('expanded');
    toggleMenu(open);
    if (open && !event.detail) $('#nav a').focus();
  });
  mobile.addEventListener('change', () => toggleMenu(false));
  document.addEventListener('click', event => {
    if (!menu.contains(event.target)) toggleMenu(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && bar.classList.contains('expanded')) {
      toggleMenu(false);
      menu.focus();
    }
  });
  bar.addEventListener('focusout', event => {
    if (event.relatedTarget && !bar.contains(event.relatedTarget)) toggleMenu(false);
  });
  $('.language').addEventListener('click', event => {
    event.currentTarget.hash = location.hash;
  });

  // Only measure once per frame. Normal scrolling stays under the reader's control.
  let frame, current = -1;
  const mountains = $('.mountains');
  const mac = $('.mac');
  const sheet = $('.sheet');
  const lines = all('.sentences button');
  let manualFocus = false;
  function focusLine(i) {
    if (lines[i].getAttribute('aria-pressed') === 'true') return;
    lines.forEach((line, n) => {
      pressed(line, i === n);
      line.style.setProperty('--distance', Math.abs(n - i));
    });
  }
  function syncScroll() {
    frame = 0;
    const y = Math.max(0, window.scrollY);
    const threshold = bar.offsetHeight + Math.min(150, window.innerHeight * .22);
    const active = sections.reduce((last, section, i) =>
      section.getBoundingClientRect().top < threshold ? i : last, -1);
    if (sheet && !manualFocus && !motion.matches) {
      const { top, height } = sheet.getBoundingClientRect();
      const progress = (window.innerHeight - top - height * .5) / window.innerHeight;
      if (progress > 0 && progress < 1) focusLine(Math.floor(progress * lines.length));
    }
    if (active !== current) {
      outlineLinks[current]?.removeAttribute('aria-current');
      outlineLinks[active]?.setAttribute('aria-current', 'location');
      current = active;
    }
    bar.classList.toggle('scrolled', y > 4);
    if (hero && y < 1600) {
      const progress = motion.matches ? 0 : Math.min(1, y / 520);
      mountains.style.setProperty('--offset', `${progress * 62}px`);
      mac.style.setProperty('--scale', mobile.matches ? 1 : 1 + progress * .042);
    }
  }
  function requestSync() {
    if (!frame) frame = requestAnimationFrame(syncScroll);
  }
  window.addEventListener('scroll', requestSync, { passive: true });
  window.addEventListener('resize', requestSync);
  motion.addEventListener('change', requestSync);
  window.addEventListener('pageshow', requestSync);
  syncScroll();

  if ('IntersectionObserver' in window && !motion.matches) {
    const reveal = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          entry.target.classList.remove('waiting');
          reveal.unobserve(entry.target);
        }
      });
    }, { rootMargin: '0px 0px 40px' });
    all('.rise').forEach(block => {
      if (block.getBoundingClientRect().top > window.innerHeight) {
        block.classList.add('waiting');
        reveal.observe(block);
      }
    });
  }

  function setupTour() {
    const demo = $('#demo');
    const tour = $('.tour');
    const player = $('.player');
    const views = all('.modes button');
    const journal = $('.journal');
    const source = $('.md-source');
    const viewport = $('.paper-viewport');
    const chapters = all('[data-chapter]');
    const pages = all('.journal section');
    const sentence = $('#sentence');
    const original = sentence.textContent;
    const narrow = matchMedia('(max-width: 650px)');
    let chapter = 0, timer, action, ring, typing = false;

    function sidebar(open) {
      $('#outline').hidden = !open;
      $('.sidebar-toggle').setAttribute('aria-expanded', String(open));
    }
    function selectChapter(i, animate = true) {
      chapter = i;
      chapters.forEach((button, n) => pressed(button, n === i));
      pages.forEach((page, n) => page.classList.toggle('current', n === i));
      const block = (source.hidden ? journal : source).children[i];
      const inset = mac.dataset.mode === 'focus' ? (viewport.clientHeight - block.offsetHeight) / 2 : 34;
      const max = block.parentElement.offsetHeight - viewport.clientHeight;
      viewport.scrollTo({
        top: i ? Math.min(max, block.offsetTop - Math.max(20, inset)) : 0,
        behavior: animate ? behavior() : 'instant'
      });
    }
    function changeMode(mode, fromStart = false) {
      mac.dataset.mode = mode;
      journal.hidden = mode === 'source';
      source.hidden = !journal.hidden;
      sentence.contentEditable = mode === 'live' ? 'plaintext-only' : 'false';
      all('[data-view]').forEach(button => pressed(button, mode === button.dataset.view));
      pages.forEach(page => {
        if (mode === 'focus') {
          page.tabIndex = 0;
          page.setAttribute('role', 'button');
        } else {
          page.removeAttribute('tabindex');
          page.removeAttribute('role');
        }
      });
      $('.demo-note').textContent = views.find(v => v.dataset.view === mode).dataset.note;
      let next = fromStart ? 0 : chapter;
      if (mode === 'focus' && !next) next = 2;
      if (narrow.matches) sidebar(false);
      selectChapter(next, false);
      if (!motion.matches) {
        (source.hidden ? journal : source).animate(
          [{ opacity: .35, transform: 'translateY(9px)' }, { opacity: 1, transform: 'none' }],
          { duration: 430, easing: 'cubic-bezier(.22,.68,.24,1)' }
        );
      }
    }
    function pause() {
      clearTimeout(timer);
      clearTimeout(action);
      if (typing) sentence.textContent = original;
      typing = false;
      timer = null;
      ring?.cancel();
      tour.classList.remove('playing');
      player.setAttribute('aria-label', player.dataset.start);
    }
    function play(i) {
      pause();
      if (i >= views.length) return;
      changeMode(views[i].dataset.view, true);
      tour.classList.add('playing');
      player.setAttribute('aria-label', player.dataset.stop);
      const duration = 4800;
      if (!motion.matches) {
        ring = $('circle', player).animate(
          [{ strokeDashoffset: 100 }, { strokeDashoffset: 0 }], { duration });
        const mode = views[i].dataset.view;
        if (mode === 'live' && sentence.textContent === original) {
          // Animate only the unmodified example, never a visitor's own sentence.
          let length = Math.floor(original.length / 3);
          typing = true;
          const type = () => {
            sentence.textContent = original.slice(0, ++length);
            if (length < original.length) action = setTimeout(type, 3450 / original.length);
            else typing = false;
          };
          action = setTimeout(type, 680);
        } else if (mode === 'source') {
          $('#plain').animate([{ backgroundColor: '#b0ecc6' }, { backgroundColor: 'transparent' }],
            { duration: 2300, delay: 550 });
        } else if (mode === 'focus') {
          action = setTimeout(() => selectChapter(3), 2100);
        } else if (mode === 'read') {
          action = setTimeout(() => viewport.scrollBy({ top: 105, behavior: behavior() }), 2050);
        }
      }
      timer = setTimeout(() => play(i + 1), duration);
    }
    $('#watch').addEventListener('click', event => {
      event.preventDefault();
      // The entrance animation can still be running. Use layout coordinates.
      window.scrollTo({ top: hero.offsetTop + demo.offsetTop - bar.offsetHeight - 28, behavior: behavior() });
      player.focus({ preventScroll: true });
      play(0);
    });
    player.addEventListener('click', () => {
      if (timer) return pause();
      const i = views.findIndex(v => v.dataset.view === mac.dataset.mode);
      play(i === views.length - 1 ? 0 : i);
    });
    mac.addEventListener('focusin', pause);
    mac.addEventListener('pointerdown', pause);
    all('[data-view]').forEach(button => button.addEventListener('click', () => {
      pause();
      const mode = button.dataset.view;
      const toggleOff = mac.contains(button) && mode === mac.dataset.mode;
      changeMode(toggleOff ? 'live' : mode, !mac.contains(button));
    }));
    $('.sidebar-toggle').addEventListener('click', () => {
      pause();
      sidebar($('#outline').hidden);
    });
    chapters.forEach((button, i) => button.addEventListener('click', () => {
      pause();
      if (narrow.matches) sidebar(false);
      selectChapter(i);
    }));
    pages.forEach((page, i) => {
      function focusLine() {
        if (mac.dataset.mode !== 'focus') return;
        pause();
        selectChapter(i);
      }
      page.addEventListener('click', focusLine);
      page.addEventListener('keydown', event => {
        if (mac.dataset.mode === 'focus' && ['Enter', ' '].includes(event.key)) {
          event.preventDefault();
          focusLine();
        }
      });
    });
    // The sample is temporary. Its text never leaves this page.
    sentence.contentEditable = 'plaintext-only';
    sentence.addEventListener('beforeinput', event => {
      if (event.isComposing) return;
      if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
        event.preventDefault();
        sentence.blur();
      }
    });
    sentence.addEventListener('blur', () => {
      const text = sentence.textContent.trim().replace(/\s+/g, ' ') || original;
      sentence.textContent = $('#plain').textContent = text;
    });
    sentence.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        sentence.textContent = original;
        sentence.blur();
      }
    });
    sidebar(!narrow.matches);
    narrow.addEventListener('change', () => sidebar(!narrow.matches));
    if ('ResizeObserver' in window) {
      new ResizeObserver(() => selectChapter(chapter, false)).observe(viewport);
    }
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(([entry]) => {
        if (!entry.isIntersecting) pause();
      }).observe(mac);
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  }

  function setupPaper() {
    // A direct choice always takes precedence over the scroll demonstration.
    const freeze = () => { manualFocus = true; };
    $('.studio').addEventListener('focusin', freeze);
    $('#strength').addEventListener('input', freeze);
    lines.forEach((line, i) => line.addEventListener('click', () => {
      freeze();
      focusLine(i);
    }));
    const strength = $('#strength');
    function update() {
      strength.style.setProperty('--value', `${strength.value}%`);
      $('.sentences').style.setProperty('--blur', `${strength.valueAsNumber / 40}px`);
      $('output').value = strength.value;
    }
    strength.addEventListener('input', update);
    update();
    const swatches = all('.swatches button');
    swatches.forEach(button => button.addEventListener('click', () => {
      $('.sheet').dataset.swatch = button.dataset.swatch;
      $('#theme-name').textContent = button.title;
      swatches.forEach(other => pressed(other, button === other));
    }));
  }

  function setupGallery() {
    const track = $('.track');
    const cards = all('.feature', track);
    const dots = all('.dots button');
    const [previous, next] = all('.arrows button');
    let index = 0;
    function update(i) {
      index = i;
      dots.forEach((dot, n) => {
        pressed(dot, i === n);
        cards[n].classList.toggle('active', i === n);
      });
      previous.disabled = i === 0;
      next.disabled = i === cards.length - 1;
    }
    function show(i) {
      if (i < 0 || i >= cards.length) return;
      track.scrollTo({ left: cards[i].offsetLeft - cards[0].offsetLeft, behavior: behavior() });
    }
    previous.addEventListener('click', () => show(index - 1));
    next.addEventListener('click', () => show(index + 1));
    dots.forEach((dot, n) => dot.addEventListener('click', () => show(n)));
    track.addEventListener('scroll', () => {
      const step = cards[1].offsetLeft - cards[0].offsetLeft;
      const i = Math.round(track.scrollLeft / step);
      if (cards[i] && i !== index) update(i);
    }, { passive: true });
    track.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      show(index + (event.key === 'ArrowLeft' ? -1 : 1));
    });
    update(0);
  }

  if (hero) {
    setupTour();
    setupPaper();
    setupGallery();
  }
  const filter = $('#find-key');
  if (filter) {
    const rows = all('.key-table tr');
    filter.addEventListener('input', () => {
      const query = filter.value.trim().toLowerCase();
      rows.forEach(row => row.hidden = !row.textContent.toLowerCase().includes(query));
      $('#no-keys').hidden = rows.some(row => !row.hidden);
    });
  }
})();
