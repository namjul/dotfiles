-- Shorter version of the most frequent way of going outside of terminal window
vim.keymap.set('t', '<C-h>', [[<C-\><C-N><C-w>h]])

-- Paste before/after linewise
local cmd = vim.fn.has('nvim-0.12') == 1 and 'iput' or 'put'
vim.keymap.set({ 'n', 'x' }, '[p', '<Cmd>exe "' .. cmd .. '! " . v:register<CR>', { desc = 'Paste Above' })
vim.keymap.set({ 'n', 'x' }, ']p', '<Cmd>exe "' .. cmd .. ' "  . v:register<CR>', { desc = 'Paste Below' })

vim.keymap.set('c', '<C-a>', '<Home>')
vim.keymap.set('c', '<C-e>', '<End>')

vim.keymap.set('n', '<C-d>', '<C-d>zz', { desc = 'Up' })
vim.keymap.set('n', '<C-u>', '<C-u>zz', { desc = 'Down' })
vim.keymap.set('n', '<Down>', ':cnext<CR>', { desc = 'Next in quickfix list' })
vim.keymap.set('n', '<Left>', ':cpfile<CR>', { desc = 'Last Error in quickfix list' })
vim.keymap.set('n', '<Right>', ':cnfile<CR>', { desc = 'First Error in quickfix list' })
vim.keymap.set('n', '<S-Down>', ':lnext<CR>', { desc = 'Next in location list' })
vim.keymap.set('n', '<S-Left>', ':lpfile<CR>', { desc = 'Last Error in location list' })
vim.keymap.set('n', '<S-Right>', ':lnfile<CR>', { desc = 'First Error in location list' })
vim.keymap.set('n', '<S-Up>', ':lprev<CR>', { desc = 'Previous in location list' })
vim.keymap.set('n', '<Up>', ':cprev<CR>', { desc = 'Previous in quickfix list' })
vim.keymap.set('n', 'J', 'mzJ`z', { desc = 'Join lines' })
vim.keymap.set('n', 'N', 'Nzzzv', { desc = 'Search Previous' })
vim.keymap.set('n', 'Q', '', { desc = 'avoid unintentional switches to Ex mode.' })
vim.keymap.set('n', 'gp', ':lua MiniDiff.toggle_overlay()<CR>', { desc = 'Toggle git hunks preview' })
vim.keymap.set(
  'n',
  'gx',
  function() vim.ui.open(vim.fn.expand('<cWORD>')) end,
  { desc = 'Open file or URL under cursor' }
)
vim.keymap.set('n', 'n', 'nzzzv', { desc = 'Search next' })
vim.keymap.set('n', '<Tab>', 'za', { desc = 'Toggle fold' })
vim.keymap.set('n', '<F6>', '<C-i>') -- Relying on ghostty to send C-i to F6, to avoid collision between <Tab> and <C-i> (have it send F6 instead for <C-i>).

-- Insert-mode Tab and Shift-Tab live on the blink.cmp keymap.
vim.keymap.set('x', '<Tab>', '>gv', { desc = 'Indent' })
vim.keymap.set('x', '<S-Tab>', '<gv', { desc = 'Unindent' })

vim.keymap.set(
  'n',
  '-',
  '<Cmd>lua MiniFiles.open(vim.api.nvim_buf_get_name(0))<CR>',
  { desc = 'Open parent directory' }
)

-- use 'x' for cutting. works in conjuction with `vim-cutlass`
vim.keymap.set('n', 'x', 'd')
vim.keymap.set('x', 'x', 'd')
vim.keymap.set('n', 'xx', 'dd')
vim.keymap.set('n', 'X', 'D')

-- Store relative line number jumps in the jumplist if they exceed a threshold.
vim.keymap.set('n', 'k', function() return (vim.v.count > 5 and "m'" .. vim.v.count or '') .. 'k' end, { expr = true })
vim.keymap.set('n', 'j', function() return (vim.v.count > 5 and "m'" .. vim.v.count or '') .. 'j' end, { expr = true })

vim.keymap.set('i', 'jk', '<Esc>')

-- place undo points after ending signs
vim.keymap.set('i', '!', '!<C-g>u')
vim.keymap.set('i', ',', ',<C-g>u')
vim.keymap.set('i', '.', '.<C-g>u')
vim.keymap.set('i', '?', '?<C-g>u')

vim.keymap.set('n', '<Leader><Leader>', '<Cmd>b#<CR>', { desc = 'Alternate', noremap = true, silent = true })

vim.keymap.set('n', 'K', function()
  if ({ vim = true, lua = true, help = true })[vim.bo.filetype] then
    vim.fn.execute('h ' .. vim.fn.expand('<cword>'))
  end
  vim.lsp.buf.hover()
end, { desc = 'Hover Documentation' })

-- Leader mappings ===

-- Create `<Leader>` mappings
local function nmap_leader(suffix, rhs, desc, opts)
  opts = opts or {}
  opts.desc = desc
  vim.keymap.set('n', '<Leader>' .. suffix, rhs, opts)
end
local function nmap_local_leader(suffix, rhs, desc, opts)
  opts = opts or {}
  opts.desc = desc
  vim.keymap.set('n', '<Localleader>' .. suffix, rhs, opts)
end
local function xmap_leader(suffix, rhs, desc, opts)
  opts = opts or {}
  opts.desc = desc
  vim.keymap.set('x', '<Leader>' .. suffix, rhs, opts)
end

-- b is for 'buffer'
nmap_leader('ba', '<Cmd>b#<CR>', 'Alternate')
nmap_leader('bs', '<Cmd>lua Config.new_scratch_buffer()<CR>', 'Scratch')
nmap_leader('bd', '<Cmd>lua MiniBufremove.delete()<CR>', 'Delete')
nmap_leader('bD', '<Cmd>lua MiniBufremove.delete(0, true)<CR>', 'Delete!')
nmap_leader('bj', '<Cmd>Write750<CR>', '750-word journal session')
nmap_leader('bw', '<Cmd>lua MiniBufremove.wipeout()<CR>', 'Wipeout')
nmap_leader('bW', '<Cmd>lua MiniBufremove.wipeout(0, true)<CR>', 'Wipeout!')

-- e is for 'explore' and 'edit'
local edit_config_file = function(filename)
  return '<Cmd>edit ' .. vim.fn.stdpath('config') .. '/plugin/' .. filename .. '<CR>'
end
nmap_leader('eo', edit_config_file('10_options.lua'), 'Options config')
nmap_leader('em', edit_config_file('11_mappings.lua'), 'Mappings config')
nmap_leader('ep', edit_config_file('20_plugins.lua'), 'Plugins config')
nmap_leader('es', '<Cmd>edit ~/.ssh/config<CR>', 'SSH config')

-- f is for 'fuzzy find'
nmap_leader('f/', '<Cmd>Pick history scope="/"<CR>', '"/" history')
nmap_leader('f:', '<Cmd>Pick history scope=":"<CR>', '":" history')
nmap_leader('ff', '<Cmd>Pick files<CR>', 'Files')
nmap_leader('fb', '<Cmd>Pick buffers<CR>', 'Buffers')
nmap_leader('fc', '<Cmd>Pick git_commits<CR>', 'Commits (all)')
nmap_leader('fC', '<Cmd>Pick git_commits path="%"<CR>', 'Commits (current)')
nmap_leader('fh', '<Cmd>Pick help<CR>', 'Help tags')
nmap_leader('fH', '<Cmd>Pick hl_groups<CR>', 'Highlight groups')
nmap_leader('fl', '<Cmd>Pick buf_lines scope="all"<CR>', 'Lines (all)')
nmap_leader('fL', '<Cmd>Pick buf_lines scope="current"<CR>', 'Lines (current)')
nmap_leader('fR', '<Cmd>Pick lsp scope="references"<CR>', 'References (LSP)')
nmap_leader('fg', function()
  local minipick = require('mini.pick')
  minipick.start({
    source = {
      name = 'Git Changes (Modified + Untracked)',
      -- Generates the unified array of files dynamically
      items = vim.fn.systemlist('git ls-files -m -o --exclude-standard'),
    },
  })
end, 'Git changes')
nmap_leader('fS', '<Cmd>Pick lsp scope="workspace_symbol"<CR>', 'Symbols workspace (LSP)')
nmap_leader('fs', '<Cmd>Pick lsp scope="document_symbol"<CR>', 'Symbols buffer (LSP)')
nmap_leader('fd', '<Cmd>Pick dotfiles<CR>', 'Dotfiles')
nmap_leader('fp', '<Cmd>Pick projects<CR>', 'Personal projects')
nmap_leader('fm', '<Cmd>Pick memex<CR>', 'Memex')
nmap_leader('fv', '<Cmd>Pick visit_paths cwd=""<CR>', 'Visit paths (all)')
nmap_leader('fV', '<Cmd>Pick visit_paths<CR>', 'Visit paths (cwd)')
-- nmap_leader("fl", "<Cmd>lua require('namjul.functions.telescope').memex()<CR>",          "Search in Memex" )
-- nmap_leader("fd", "<Cmd>lua require('namjul.functions.telescope').search_dotfiles()<CR>", "Search dotfiles" )
-- nmap_leader("fr", "<Cmd>lua require('namjul.functions.telescope').find_recent()<CR>", "Find Recent Files" )

-- exception
nmap_leader('/', '<Cmd>Pick grep_live<CR>', 'Grep live')
nmap_leader('*', '<Cmd>Pick grep pattern="<cword>"<CR>', 'Grep current word')
nmap_local_leader('c', '<Cmd>Pick commands<CR>', 'Commands')
nmap_local_leader(',', '<Cmd>Pick buf_lines scope="current" preserve_order=true<CR>', 'Buffer lines')

-- s is for 'send' (Send text to neoterm buffer)
nmap_leader('s', '<Cmd>TREPLSendLine<CR>', 'Send to terminal')

-- g is for 'git'
nmap_leader('gl', '<Cmd>Gclog -n 200<CR>', 'Open Git log')
nmap_leader('gL', '<Cmd>Gclog -- %<CR>', 'Open Git log')
nmap_leader('go', '<Cmd>lua MiniDiff.toggle_overlay()<CR>', 'Toggle Git diff hunk overlay')
nmap_leader('ga', '<Cmd>Git diff --cached<CR>', 'Show Git diff of staged changes')
nmap_leader('gs', '<Cmd>Git<CR>', 'Open Git status')
nmap_leader('gc', '<Cmd>Git commit -v<CR>', 'Create Git commit')
nmap_leader('gC', '<Cmd>Git commit --amend<CR>', 'Git amend')
nmap_leader('ga', '<Cmd>Git add -p<CR>', 'Git patch')
nmap_leader('gp', '<Cmd>Git push<CR>', 'Push Git changes to remote')
nmap_leader('gd', '<Cmd>Gdiff<CR>', 'Show Git diff for current file')
nmap_leader('gw', '<Cmd>Gwrite<CR>', 'Stage current file (Git add)')
nmap_leader('gbr', '<Cmd>GBrowse<CR>', 'Open file in Git remote (browser)')
nmap_leader('gx', '<Cmd>lua MiniGit.show_at_cursor()<CR>', 'Show Git info at cursor')

xmap_leader('gx', '<Cmd>lua MiniGit.show_at_cursor()<CR>', 'Show at selection')

-- L is for 'Lua'
nmap_leader('Lc', '<Cmd>lua Config.log_clear()<CR>', 'Clear log')
nmap_leader('Ls', '<Cmd>lua Config.log_print()<CR>', 'Show log')
nmap_leader('LL', '<Cmd>luafile %<CR><Cmd>echo "Sourced lua"<CR>', 'Source buffer')

-- o is for `other`
nmap_leader('oo', ':only<CR>', 'Make the current window the only one on the screen')
nmap_leader('ot', '<Cmd>lua MiniTrailspace.trim()<CR>', 'Trim trailspace')
nmap_leader('oh', '<Cmd>lua MiniNotify.show_history()<CR>', 'Notification history')
nmap_leader('or', '<Cmd>lua MiniMisc.resize_window()<CR>', 'Resize to default width')
nmap_leader('om', function()
  -- source: https://github.com/wincent/wincent/blob/e104d2efaf1bbf061d91cd2549d0a9efc390aa68/aspects/nvim/files/.config/nvim/plugin/mappings/leader.lua#L89
  local window = vim.api.nvim_get_current_win()
  local is_zoomed = vim.w[window].is_zoomed == true
  if is_zoomed then
    vim.cmd('wincmd =') -- Equalize size (`: help CTRL-W_=`).
    vim.w[window].is_zoomed = nil
  else
    vim.w[window].is_zoomed = true
    vim.cmd('wincmd |') -- Maximize horizontal size (`:help CTRL-W__`).
    vim.cmd('wincmd _') -- Maximize vertical size (`:help CTRL-W_bar`).
  end
end, 'Toggle maximize split')
nmap_leader('oq', '<Cmd>lua Config.toggle_quickfix("global")<CR>', 'Quickfix')
nmap_local_leader('oq', '<Cmd>lua Config.toggle_quickfix("local")<CR>', 'Quickfix')

vim.keymap.set('n', '<leader>ol', function()
  local var = vim.fn.expand('<cword>')
  local line = 'console.log("' .. var .. ':", ' .. var .. ');'
  vim.api.nvim_put({ line }, 'l', true, true)
end)

-- t stands for terminal/translate/task
nmap_leader('tT', '<Cmd>belowright Tnew<CR>', 'Terminal (horizontal)')
nmap_leader('tt', '<Cmd>vertical Tnew<CR>', 'Terminal (vertical)')
nmap_leader('tl', '<Cmd>Tredo<CR>', 'Terminal (redo)')
nmap_leader('te', '<Cmd>Trans en <CR>', 'Translate to English(word under cursor)')
nmap_leader('tg', '<Cmd>Trans de <CR>', 'Translate to German(word under cursor)')
nmap_leader('tr', '<Cmd>OverseerRun<CR>', 'Run task')
nmap_leader('ta', '<Cmd>OverseerTaskAction<CR>', 'Run task action')
nmap_leader('ts', '<Cmd>OverseerShell<CR>', 'Run shell task')

-- misc
nmap_leader('2', '<Cmd>w<CR>:! ./%<CR>', 'Execute current file')
nmap_leader('3', '<Cmd>!chmod +x %<CR>', 'Make current file executable')
nmap_leader('q', '<Cmd>quit<CR>', 'Quites the current window and vim if its the last')
nmap_leader('x', '<Cmd>exit<CR>', 'like ":wq"')
nmap_leader('y', '"+y', 'Yank into clipboard')
local function copy_path(file)
  vim.fn.setreg('+', file)
  print(file)
end
nmap_leader(
  'p',
  function() copy_path(vim.fn.expand('%')) end,
  'Copy the path of the current file to clipboard (mnemonic: path; useful when you have a lot of splits and the status line gets truncated).'
)
nmap_leader(
  'P',
  function()
    copy_path(vim.fn.join({ vim.fn.expand('%'), vim.fn.line('.'), vim.fn.col('.') }, ':'))
  end,
  'Copy the path of the current file with line and column to clipboard.'
)
nmap_leader('R', function()
  -- Unload the lua namespace so that the next time require('config.X') is called
  -- it will reload the file
  require('namjul.utils').unload_lua_namespace('namjul')
  -- Make sure all open buffers are saved
  vim.cmd('silent wa')
  -- Execute our vimrc lua file again to add back our maps
  dofile(vim.fn.stdpath('config') .. '/init.lua')
  print('Reloaded vimrc!')
end, 'Reload vimrc')

xmap_leader('p', '"_dP"', 'Paste without overide')

-- l is for 'LSP' (Language Server Protocol)
nmap_leader('lf', '<Cmd>lua require("conform").format({ lsp_fallback = true })<CR>', 'Format')

vim.api.nvim_create_autocmd('User', {
  pattern = 'LspAttached',
  desc = 'LSP actions',
  callback = function(arg)
    nmap_leader('lk', function() vim.diagnostic.goto_prev({ enable_popup = false }) end, 'Diagnostic Previous')
    nmap_leader('ll', function() vim.diagnostic.goto_next({ enable_popup = false }) end, 'Diagnostic Previous')
    nmap_leader('la', vim.lsp.buf.code_action, '[C]ode [A]ction') -- conflicts with <leader>c

    nmap_leader('le', function() vim.diagnostic.open_float() end, 'LSP open diagnostic')
    nmap_leader('li', function() vim.diagnostic.setloclist() end, 'LSP open locallist')

    nmap_leader('lr', vim.lsp.buf.rename, '[R]e[n]ame')

    vim.keymap.set('n', 'gd', vim.lsp.buf.definition, { desc = '[G]oto [D]efinition' })
    nmap_leader('lR', vim.lsp.buf.references, '[G]oto [R]eferences')
    nmap_leader('lh', vim.lsp.buf.hover, '[G]oto [R]eferences')
  end,
})
