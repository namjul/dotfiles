local minideps = require('mini.deps')
local add, now, later = minideps.add, minideps.now, minideps.later
local now_if_args = vim.fn.argc(-1) > 0 and now or later

-- Step one ===
add({ name = 'mini.nvim' })

now(function()
  require('mini.basics').setup({
    options = { basic = false }, -- Manage options manually in a spirit of transparency
    mappings = { windows = false, move_with_alt = true, option_toggle_prefix = [[yo]] },
  })
end)

now(function() require('mini.icons').setup() end)

now(function()
  require('mini.notify').setup()
  vim.notify = require('mini.notify').make_notify()
end)

now(function()
  require('mini.statusline').setup({
    content = {
      active = function()
        local minisl = require('mini.statusline')

        local mode, mode_hl = minisl.section_mode({ trunc_width = 100 })
        -- Hide dev info before filename falls back to basename-only.
        local git = minisl.section_git({ trunc_width = 100 })
        local diff = minisl.section_diff({ trunc_width = 100 })
        local diagnostics = minisl.section_diagnostics({ trunc_width = 100 })
        local lsp = minisl.section_lsp({ trunc_width = 100 })
        -- Keep full path (%F) on moderately narrow windows.
        local filename = minisl.section_filename({ trunc_width = 60 })
        local fileinfo = minisl.section_fileinfo({ trunc_width = 100 })
        local location = minisl.section_location({ trunc_width = 75 })
        local search = minisl.section_searchcount({ trunc_width = 75 })

        return minisl.combine_groups({
          { hl = mode_hl, strings = { mode } },
          { hl = 'MiniStatuslineDevinfo', strings = { git, diff, diagnostics, lsp } },
          '%<',
          { hl = 'MiniStatuslineFilename', strings = { filename } },
          '%=',
          { hl = 'MiniStatuslineFileinfo', strings = { fileinfo } },
          { hl = mode_hl, strings = { search, location } },
        })
      end,
    },
  })
end)

now(function() require('mini.tabline').setup({ tabpage_section = 'right' }) end)

now_if_args(function()
  add({
    source = 'nvim-treesitter/nvim-treesitter',
    checkout = 'main',
    hooks = { post_checkout = function() vim.cmd('TSUpdate') end },
  })
  -- add('nvim-treesitter/nvim-treesitter-textobjects')
  add('nvim-treesitter/nvim-treesitter-context')

  -- `main` has no nvim-treesitter.configs: install parsers, enable Neovim highlight/indent yourself.
  require('nvim-treesitter').install({
    'tsx',
    'typescript',
    'javascript',
    'toml',
    'fish',
    'markdown',
    'markdown_inline',
    'vue',
    'bash',
    'rust',
    'php',
    'json',
    'http',
    'graphql',
    'yaml',
    'html',
    'lua',
    'scss',
    'css',
    'glimmer',
    'mermaid',
  })

  vim.api.nvim_create_autocmd('FileType', {
    group = vim.api.nvim_create_augroup('namjul.treesitter', { clear = true }),
    callback = function(ev)
      if vim.fn.getcmdwintype() ~= '' then return end

      local lang = vim.treesitter.language.get_lang(ev.match)
      if not lang then return end

      local ok = pcall(vim.treesitter.start, ev.buf, lang)
      if not ok then return end

      if ev.match ~= 'python' then vim.bo[ev.buf].indentexpr = "v:lua.require'nvim-treesitter'.indentexpr()" end
    end,
  })

  vim.treesitter.language.register('markdown', 'mdx') -- the someft filetype will use the python parser and queries.

  require('vim.treesitter.query').add_predicate('is-mise?', function(_, _, bufnr, _)
    local filepath = vim.api.nvim_buf_get_name(tonumber(bufnr) or 0)
    return string.match(filepath, '.*mise.*%.toml$') ~= nil
  end, { force = true, all = false })
end)

now_if_args(function()
  local minifiles = require('mini.files')
  minifiles.setup({
    windows = { preview = true },

    mappings = {
      go_in = 'L',
      go_in_plus = '<CR>',
      go_out = '-',
      go_out_plus = '',
    },

    options = {
      use_as_default_explorer = true,
    },
  })

  local minipick = require('mini.pick')
  minipick.setup({
    mappings = {
      refine = '<C-g>',
      refine_marked = '<M-g>',
      move_start = '<C-j>',
    },
  })
  vim.ui.select = minipick.ui_select

  local miniextra = require('mini.extra')
  miniextra.setup()

  minipick.registry.projects = function()
    local cwd = vim.fn.expand('~/code')
    local choose = function(item)
      vim.schedule(function() minipick.builtin.files(nil, { source = { cwd = item.path } }) end)
    end
    return miniextra.pickers.explorer({ cwd = cwd }, { source = { choose = choose } })
  end

  minipick.registry.dotfiles = function()
    local cwd = vim.fn.expand('~/.dotfiles')
    return MiniPick.builtin.files(nil, { source = { cwd = cwd } })
  end

  minipick.registry.memex = function()
    local cwd = vim.fn.expand('~/Dropbox/memex')
    -- local mappings = { wipeout = { char = '<C-d>', func = function ()
    --   print('TODO: https://github.com/nvim-telescope/telescope-live-grep-args.nvim')
    -- end  } }
    -- return MiniExtra.pickers.cli({ cwd = cwd }, { mappings = mappings })
    return miniextra.pickers.explorer({ cwd = cwd })
  end

  local set_cwd = function()
    local path = (minifiles.get_fs_entry() or {}).path
    if path == nil then return vim.notify('Cursor is not on valid entry') end
    vim.fn.chdir(vim.fs.dirname(path))
  end

  -- Yank in register full path of entry under cursor
  local yank_path = function()
    local path = (minifiles.get_fs_entry() or {}).path
    if path == nil then return vim.notify('Cursor is not on valid entry') end
    vim.fn.setreg(vim.v.register, path)
  end

  vim.api.nvim_create_autocmd('User', {
    pattern = 'MiniFilesBufferCreate',
    callback = function(args)
      local b = args.data.buf_id
      -- TODO add keymap to navigate to cwd
      vim.keymap.set('n', 'cd', set_cwd, { buffer = b, desc = 'Set cwd' })
      vim.keymap.set('n', 'gy', yank_path, { buffer = b, desc = 'Yank path' })
    end,
  })

  local dotfiles_augroup = vim.api.nvim_create_augroup('dotfiles', {})
  vim.api.nvim_create_autocmd('User', {
    group = dotfiles_augroup,
    pattern = 'MiniFilesExplorerOpen',
    callback = function()
      minifiles.set_bookmark('d', vim.fs.normalize('~/.dotfiles'), { desc = 'Dotfiles' })
      minifiles.set_bookmark('c', vim.fn.stdpath('config'), { desc = 'Config' })
      minifiles.set_bookmark('p', vim.fn.stdpath('data') .. '/site/pack/deps/opt', { desc = 'Plugins' })
      minifiles.set_bookmark('w', vim.fn.getcwd, { desc = 'Working directory' })
      minifiles.set_bookmark('m', vim.fs.normalize('~/Dropbox/memex/'), { desc = 'Memex' })
    end,
  })

  -- currently not possible: https://github.com/nvim-mini/mini.nvim/discussions/2025#discussioncomment-14515019
  --
  -- local capabilities = {
  --   willRenameFiles = 'willRename',
  --   willCreateFiles = 'willCreate',
  --   willDeleteFiles = 'willDelete',
  -- }
  --
  -- local miniEvents = {
  --   willRenameFiles = { 'MiniFilesActionRename' },
  --   willCreateFiles = { 'MiniFilesActionCreate' },
  --   willDeleteFiles = { 'MiniFilesActionDelete' },
  -- }
  --
  -- local function setup_events(subscribe)
  --   for capability in pairs(capabilities) do
  --     subscribe(capability, miniEvents[capability])
  --   end
  -- end
  --
  -- local lsp_file_operations_augroup = vim.api.nvim_create_augroup('mini-lsp-file-operations', {})
  -- setup_events(function(capability, event)
  --   vim.api.nvim_create_autocmd('User', {
  --     group = lsp_file_operations_augroup,
  --     pattern = event,
  --     callback = function(args)
  --       local clients = vim.lsp.get_clients()
  --       local method = 'workspace/' .. capability
  --       local operation = capabilities[capability]
  --
  --       -- Check if any client supports this operation
  --       local has_support = false
  --       for _, client in ipairs(clients) do
  --         local caps = client.server_capabilities
  --         if caps.workspace and caps.workspace.fileOperations and caps.workspace.fileOperations[operation] then
  --           has_support = true
  --           break
  --         end
  --       end
  --
  --       if not has_support then return end
  --
  --       -- Build params
  --       local params = { files = {} }
  --
  --       if capability == 'willRenameFiles' then
  --         table.insert(params.files, {
  --           oldUri = vim.uri_from_fname(args.data.from),
  --           newUri = vim.uri_from_fname(args.data.to),
  --         })
  --       else
  --         table.insert(params.files, {
  --           uri = vim.uri_from_fname(args.data.path),
  --         })
  --       end
  --
  --       -- Send to all supporting clients
  --       for _, client in ipairs(clients) do
  --         local caps = client.server_capabilities
  --         if caps.workspace and caps.workspace.fileOperations and caps.workspace.fileOperations[operation] then
  --           client.request(method, params, function(err, result)
  --             print('vim.lsp.util.apply_workspace_edit', result, client.offset_encoding)
  --             if result then vim.lsp.util.apply_workspace_edit(result, client.offset_encoding) end
  --           end)
  --         end
  --       end
  --     end,
  --   })
  -- end)
end)

-- Step two ===

later(function() require('mini.bracketed').setup() end)

later(function() require('mini.bufremove').setup() end)

later(function() require('mini.cursorword').setup() end)

later(function() require('mini.move').setup() end)

later(function()
  local miniclue = require('mini.clue')
  miniclue.setup({
    triggers = {
      -- Leader triggers
      { mode = 'n', keys = '<Leader>' },
      { mode = 'x', keys = '<Leader>' },

      -- `[` and `]` keys
      { mode = 'n', keys = '[' },
      { mode = 'n', keys = ']' },

      -- Built-in completion
      { mode = 'i', keys = '<C-x>' },

      -- `g` key
      { mode = 'n', keys = 'g' },
      { mode = 'x', keys = 'g' },

      -- Marks
      { mode = 'n', keys = "'" },
      { mode = 'n', keys = '`' },
      { mode = 'x', keys = "'" },
      { mode = 'x', keys = '`' },

      -- Registers
      { mode = 'n', keys = '"' },
      { mode = 'x', keys = '"' },
      { mode = 'i', keys = '<C-r>' },
      { mode = 'c', keys = '<C-r>' },

      -- Window commands
      { mode = 'n', keys = '<C-w>' },

      -- `z` key
      { mode = 'n', keys = 'z' },
      { mode = 'x', keys = 'z' },
    },

    clues = {
      -- Enhance this by adding descriptions for <Leader> mapping groups
      miniclue.gen_clues.square_brackets(),
      miniclue.gen_clues.builtin_completion(),
      miniclue.gen_clues.g(),
      miniclue.gen_clues.marks(),
      miniclue.gen_clues.registers(),
      miniclue.gen_clues.windows(),
      miniclue.gen_clues.z(),
    },
  })
end)

later(function()
  local minimisc = require('mini.misc')
  minimisc.setup()
  Config.toggle_auto_rooter() -- init
end)

later(function()
  require('mini.diff').setup({
    view = {
      style = 'sign',
    },
  })
end)

later(function()
  local map_multistep = require('mini.keymap').map_multistep
  map_multistep('i', '<CR>', { 'minipairs_cr' })
  map_multistep('i', '<BS>', { 'hungry_bs', 'minipairs_bs' })
end)

later(function()
  require('mini.surround').setup({
    mappings = {
      add = 'sa', -- Add surrounding in Normal and Visual modes
      delete = 'sd', -- Delete surrounding
      find = 'sf', -- Find surrounding (to the right)
      find_left = 'sF', -- Find surrounding (to the left)
      highlight = 'sh', -- Highlight surrounding
      replace = 'sr', -- Replace surrounding
      update_n_lines = 'sn', -- Update `n_lines`
      suffix_last = 'l', -- Suffix to search with "prev" method
      suffix_next = 'n', -- Suffix to search with "next" method
    },
  })
end)

later(function() require('mini.indentscope').setup() end)

-- conflicts with neovim visual selections
-- later(function() require('mini.ai').setup() end)

later(function() require('mini.pairs').setup() end)

later(function() require('mini.trailspace').setup() end)

later(function() require('mini.operators').setup() end)

later(function() require('mini.splitjoin').setup() end)

later(function() require('mini.jump').setup() end)

later(function() require('mini.git').setup() end)

later(function()
  local hipatterns = require('mini.hipatterns')
  hipatterns.setup({
    highlighters = {
      fixme = { pattern = '[Xx][Xx][Xx]', group = 'MiniHipatternsFixme' },
      hack = { pattern = '%f[%w]()HACK()%f[%W]', group = 'MiniHipatternsHack' },
      todo = { pattern = '%f[%w]()TODO()%f[%W]', group = 'MiniHipatternsTodo' },
      note = { pattern = '%f[%w]()NOTE()%f[%W]', group = 'MiniHipatternsNote' },
      hex_color = hipatterns.gen_highlighter.hex_color(),
    },
  })
end)

-- Language server configurations ===
later(function()
  add('neovim/nvim-lspconfig')
  add('mason-org/mason.nvim')
  add('mason-org/mason-lspconfig.nvim')
  add('WhoIsSethDaniel/mason-tool-installer.nvim')
  namjul.lsp.init()
end)

-- Linting ===
later(function()
  add('mfussenegger/nvim-lint')

  local function find_nodemodules_bin(binary_name, start_dir)
    local current_dir = start_dir or vim.fn.getcwd()

    local matcher = function(dir)
      local binary_path = dir .. '/node_modules/.bin/' .. binary_name
      if vim.fn.executable(binary_path) == 1 then return binary_path end
      return nil
    end

    local start_match = matcher(current_dir)
    if start_match then return start_match end

    for path in vim.fs.parents(current_dir) do
      local match = matcher(path)
      if match then return match end
    end

    return nil -- Not found
  end

  local eslint_config_files = {
    'eslint.config.ts',
    'eslint.config.mts',
    'eslint.config.cts',
    'eslint.config.js',
    'eslint.config.mjs',
    'eslint.config.cjs',
    '.eslintrc',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.json',
    '.eslintrc.yaml',
    '.eslintrc.yml',
  }

  local has_lint, lint = pcall(require, 'lint')
  if has_lint then
    local linters = {
      eslint = {
        filetypes = {
          'javascript',
          'javascriptreact',
          'javascript.jsx',
          'typescript',
          'typescriptreact',
          'typescript.tsx',
          'vue',
        },
        cmd = function(cwd)
          if not cwd then return nil end
          local binary_name = 'eslint'
          return find_nodemodules_bin(binary_name, cwd) or binary_name
        end,
        -- ESLint resolves its config from the process working directory, not
        -- from `--stdin-filename`, so lint in the directory that owns the
        -- config rather than the LSP root (which can be a monorepo root).
        cwd = function() return vim.fs.root(0, eslint_config_files) end,
        condition = function(linter) return linter.cwd ~= nil end,
      },
    }

    -- register each linter by filetype, and as a function that `try_lint`
    -- evaluates per run: `cmd` and `args` are the only fields nvim-lint
    -- evaluates, its `cwd` schema takes a plain string, so a per-buffer cwd
    -- cannot live on the linter table directly
    for name, entry in pairs(linters) do
      local base = lint.linters[name]
      local cmd, cwd = entry.cmd, entry.cwd
      lint.linters[name] = function()
        local resolved_cwd = cwd and cwd()
        local resolved_cmd = type(cmd) == 'function' and cmd(resolved_cwd) or cmd
        local linter = type(base) == 'function' and base() or vim.deepcopy(base)
        return vim.tbl_extend('force', linter, { cmd = resolved_cmd, cwd = resolved_cwd })
      end
      for _, ft in ipairs(entry.filetypes) do
        lint.linters_by_ft[ft] = lint.linters_by_ft[ft] or {}
        if not vim.tbl_contains(lint.linters_by_ft[ft], name) then table.insert(lint.linters_by_ft[ft], name) end
      end
    end

    local lint_augroup = vim.api.nvim_create_augroup('lint', { clear = true })
    vim.api.nvim_create_autocmd({ 'BufEnter', 'BufWritePost', 'InsertLeave', 'TextChanged' }, {
      group = lint_augroup,
      callback = function()
        -- Only run the linter in buffers that you can modify in order to
        -- avoid superfluous noise, notably within the handy LSP pop-ups that
        -- describe the hovered symbol using Markdown.
        if vim.bo.modifiable then
          -- names are omitted so that `linters_by_ft` gates on the filetype
          lint.try_lint(nil, {
            -- check if linter is applicable and available
            filter = function(linter)
              local entry = linters[linter.name]
              if entry and entry.condition and not entry.condition(linter) then return false end
              local linter_cmd = linter.cmd
              return vim.fn.executable(type(linter_cmd) == 'function' and linter_cmd() or linter_cmd) == 1
            end,
          })
        end
      end,
    })
  end
end)

later(function()
  add('wincent/shannon')
  require('wincent.shannon').setup({
    keymaps = true,
    prefix = '<Localleader>s',
    agents = { 'pi', 'agy' },
  })
end)

-- Formatting ===
later(function()
  add('stevearc/conform.nvim')

  ---@param bufnr integer
  ---@param ... string
  ---@return string
  local function first(bufnr, ...)
    local conform = require('conform')
    for i = 1, select('#', ...) do
      local formatter = select(i, ...)
      if conform.get_formatter_info(formatter, bufnr).available then return formatter end
    end
    return select(1, ...)
  end

  require('conform').setup({
    notify_on_error = true,
    format_on_save = function(bufnr)
      -- Disable autoformat on certain filetypes
      local ignore_filetypes = {}
      if vim.tbl_contains(ignore_filetypes, vim.bo[bufnr].filetype) then return end
      -- Disable with a global or buffer-local variable
      if vim.g.disable_autoformat or vim.b[bufnr].disable_autoformat then return end
      -- Disable autoformat for files in a certain path
      local bufname = vim.api.nvim_buf_get_name(bufnr)
      if bufname:match('/node_modules/') then return end
      return { timeout_ms = 500, lsp_format = 'never' }
    end,
    formatters_by_ft = {
      lua = { 'stylua', lsp_format = 'fallback' },
      python = function(bufnr)
        if require('conform').get_formatter_info('ruff_format', bufnr).available then
          return { 'ruff_format' }
        else
          return { 'isort', 'black' }
        end
      end,
      javascript = function(bufnr)
        return { first(bufnr, 'deno', 'biome', 'prettierd', 'prettier'), lsp_format = 'fallback' }
      end,
      typescript = function(bufnr)
        return { first(bufnr, 'deno', 'biome', 'prettierd', 'prettier'), lsp_format = 'fallback' }
      end,
      vue = function(bufnr) return { first(bufnr, 'biome', 'prettierd', 'prettier'), lsp_format = 'fallback' } end,
      html = { 'superhtml' },
    },
  })
end)

-- Git: fugitive ===
later(function()
  add({
    source = 'tpope/vim-fugitive',
    depends = { 'tpope/vim-rhubarb', 'shumphrey/fugitive-gitlab.vim' },
  })
  add('shumphrey/fugitive-gitlab.vim')
  vim.g.fugitive_gitlab_domains = { 'https://gitlab.tools.wienfluss.net/' }
end)

later(function()
  add({
    source = 'brianhuster/live-preview.nvim',
  })
  require('livepreview.config').set({
    picker = 'mini.pick',
  })
end)

now(function()
  add('ellisonleao/gruvbox.nvim')
  vim.cmd('colorscheme custom_gruvbox')
end)

later(function()
  add('tpope/vim-abolish')
  vim.cmd([[
  Abolish teh the
  Abolish functoin function
  Abolish fucnton function
  Abolish fucntion function
  Abolish fuction function
  Abolish sord sort
]])
end)

later(function() add('andreshazard/vim-freemarker') end)

-- seperate `cut` form `delete`
later(function() add('svermeulen/vim-cutlass') end)

-- support editor config files (https://editorconfig.org/)
later(function() add('tpope/vim-sleuth') end)

later(function()
  add('windwp/nvim-ts-autotag')
  require('nvim-ts-autotag').setup()
end)

later(function() require('namjul/translator') end)

later(function()
  add('TobinPalmer/pastify.nvim')
  require('pastify').setup({
    opts = {
      absolute_path = false, -- use absolute or relative path to the working directory
      local_path = './assets/images', -- The path to put local files in, ex <cwd>/assets/images/<filename>.png
      save = 'local', -- Either 'local' or 'online' or 'local_file'
      filename = function()
        vim.fn.inputsave()
        local name = vim.fn.input('Name: ')
        vim.fn.inputrestore()
        return name
      end,
      default_ft = 'markdown', -- Default filetype to use
    },
  })
end)

later(function()
  add({ source = 'saghen/blink.cmp' })

  -- On whitespace, Tab falls through to the built-in key. With 'expandtab' that is
  -- one 'shiftwidth'. With hard tabs it is a tab in the indent, and spaces out
  -- to the next tab stop everywhere else.
  local function feed(keys)
    vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes(keys, true, true, true), 'nt', false)
    return true
  end

  local function column() return vim.api.nvim_win_get_cursor(0)[2] end

  local function in_whitespace()
    local col = column()
    return col == 0 or vim.api.nvim_get_current_line():sub(col, col):match('%s')
  end

  local function in_leading_indent() return vim.api.nvim_get_current_line():sub(1, column()):find('^%s*$') ~= nil end

  -- Spaces out to the next tab stop. Width of the text left of the cursor is the screen column.
  local function alignment_spaces()
    local width = vim.fn.strdisplaywidth(vim.api.nvim_get_current_line():sub(1, column()))
    local sw = vim.bo.softtabstop > 0 and vim.bo.softtabstop or vim.fn.shiftwidth()
    return (' '):rep(sw - width % sw)
  end

  require('blink.cmp').setup({
    snippets = { preset = 'luasnip' },
    keymap = {
      preset = 'none',
      ['<C-o>'] = { 'show', 'show_documentation', 'hide_documentation' },
      ['<C-e>'] = { 'hide', 'fallback' },
      ['<CR>'] = { 'accept', 'fallback' },
      ['<Up>'] = { 'select_prev', 'fallback' },
      ['<Down>'] = { 'select_next', 'fallback' },
      ['<C-p>'] = { 'select_prev', 'fallback_to_mappings' },
      ['<C-n>'] = {
        function(cmp)
          if cmp.is_menu_visible() then
            cmp.select_next()
          else
            cmp.accept()
          end
        end,
      },
      ['<Tab>'] = {
        function(cmp)
          if not cmp.is_menu_visible() then return end
          if #cmp.get_items() == 1 then return cmp.accept({ index = 1 }) end
          return cmp.select_next()
        end,
        'snippet_forward',
        function(cmp)
          if not in_whitespace() then
            cmp.show()
            return true
          end
          if vim.bo.expandtab or in_leading_indent() then return end
          return feed(alignment_spaces())
        end,
        'fallback',
      },
      ['<S-Tab>'] = {
        function(cmp)
          if cmp.is_menu_visible() then return cmp.select_prev() end
        end,
        'snippet_backward',
        function()
          if in_leading_indent() then return feed('<C-d>') end
          if in_whitespace() then return feed('<BS>') end
        end,
        'fallback',
      },
    },
    sources = {
      providers = {
        snippets = {
          score_offset = 10,
        },
      },
    },
    completion = {
      menu = {
        border = 'none',
        auto_show = false, -- only show menu on manual <C-space>
      },
      documentation = { window = { border = 'double' } },
      ghost_text = {
        enabled = true,
        show_with_menu = false, -- only show when menu is closed
      },
    },
    signature = { window = { border = 'double' } },
  })
end)

later(function()
  add('nvim-tree/nvim-tree.lua')
  namjul.plugin.lazy('nvim-tree.lua', {
    afterload = function()
      require('nvim-tree').setup({
        actions = {
          open_file = {
            window_picker = { enable = false },
          },
        },
        renderer = {
          indent_markers = {
            enable = true,
          },
          icons = {
            show = {
              git = false,
              folder = false,
              folder_arrow = false,
            },
          },
          special_files = {
            enable = false,
          },
        },
        git = {
          enable = false,
        },
      })
    end,
    commands = {
      'NvimTreeFindFile',
      'NvimTreeToggle',
      'NvimTreeOpen',
    },
    keymap = {
      { 'n', '<LocalLeader>f', ':NvimTreeFindFile', { silent = true } },
      { 'n', '<LocalLeader>t', ':NvimTreeToggle', { silent = true } },
    },
  })
end)

later(function()
  add('yousefakbar/notmuch.nvim')
  namjul.plugin.lazy('notmuch.nvim', {
    afterload = function()
      require('notmuch').setup({
        notmuch_db_path = '/home/hobl/.mail',
      })
    end,
    commands = {
      'Notmuch',
    },
  })
end)

later(function()
  add({ source = 'stevearc/overseer.nvim' }, { bang = true })
  namjul.plugin.lazy('overseer.nvim', {
    afterload = function()
      local overseer = require('overseer')
      overseer.setup()
      overseer.register_template({
        name = 'Pomo10',
        builder = function(params)
          return {
            cmd = { 'pomo', '10', 'rest' },
          }
        end,
      })
      overseer.register_template({
        name = 'Pomo25',
        builder = function(params)
          return {
            cmd = { 'pomo', '25', 'rest' },
          }
        end,
      })
      overseer.register_template({
        name = 'Pomo45',
        builder = function(params)
          return {
            cmd = { 'pomo', '45', 'rest' },
          }
        end,
      })
      overseer.register_template({
        name = 'Roll',
        builder = function()
          return {
            cmd = { 'spaced_inbox.py', '-r' },
            components = {
              {
                'on_output_quickfix',
                errorformat = '%f:%l:%c:%m',
                open = false,
                tail = false,
              },
              'jump_first_quickfix',
              'default',
            },
          }
        end,
      })
      vim.cmd.cnoreabbrev('OS OverseerShell')
    end,
    commands = {
      'OverseerRun',
      'OverseerOpen',
      'OverseerToggle',
      'OverseerShell',
      'OverseerTaskAction',
    },
    keymap = {
      { 'n', 'yot', 'OverseerToggle', { silent = true, desc = 'Task runner' } },
    },
  })
end)

later(function()
  add('mbbill/undotree')
  namjul.plugin.lazy('undotree', {
    beforeload = function()
      vim.g.undotree_HighlightChangedText = 0
      vim.g.undotree_SetFocusWhenToggle = 1
      vim.g.undotree_WindowLayout = 2
      vim.g.undotree_DiffCommand = 'diff -u'
    end,
    keymap = {
      { 'n', 'you', ':UndotreeToggle', { silent = true } },
    },
  })
end)

-- Snippet collection =========================================================
later(function()
  add({ source = 'L3MON4D3/LuaSnip', checkout = 'v2.4.0' })
  -- Tell LuaSnip to load on demand based on file-type.
  require('luasnip.loaders.from_lua').load({
    lazy_paths = { '~/.config/nvim/lua/namjul/snippets' },
    -- paths = {"~/.config/nvim/lua/namjul/snippets"}
  })
end)

later(function() require('mini.visits').setup() end)

later(function()
  add({
    source = 'ThePrimeagen/harpoon',
    checkout = 'harpoon2',
    depends = { 'nvim-lua/plenary.nvim' },
  })

  local harpoon = require('harpoon').setup()

  vim.keymap.set('n', '<Leader>ha', function() harpoon:list():add() end, { desc = 'Add file to harpoon' })
  vim.keymap.set(
    'n',
    '<Leader>hl',
    function() harpoon.ui:toggle_quick_menu(harpoon:list()) end,
    { desc = 'Toggle harpoon menu' }
  )
  vim.keymap.set('n', '<C-h>', function() harpoon:list():select(1) end, { desc = 'Harpoon: Goto(1)' })
  vim.keymap.set('n', '<C-j>', function() harpoon:list():select(2) end, { desc = 'Harpoon: Goto(2)' })
  vim.keymap.set('n', '<C-k>', function() harpoon:list():select(3) end, { desc = 'Harpoon: Goto(3)' })
  vim.keymap.set('n', '<C-l', function() harpoon:list():select(4) end, { desc = 'Harpoon: Goto(4)' })
end)

-- Better built-in terminal ===
later(function()
  add('kassio/neoterm')

  -- Enable bracketed paste
  vim.g.neoterm_bracketed_paste = 1

  -- Don't add extra call to REPL when sending
  vim.g.neoterm_direct_open_repl = 1

  -- direct_open_repl joins this into the terminal's command. Sends fall back to a shell.
  vim.g.neoterm_repl_command = { vim.g.neoterm_shell, vim.g.neoterm_eof }

  -- :packadd skips 'ftdetect/', so neoterm's per-filetype REPL commands never load
  -- on their own. Source them and run the group for the buffer that is already open.
  -- The first send fixes the REPL for the session; later sends reuse that terminal.
  local ftdetect = vim.api.nvim_get_runtime_file('ftdetect/set_repl_cmd.vim', false)[1]
  if ftdetect then
    vim.cmd('source ' .. vim.fn.fnameescape(ftdetect))
    vim.cmd('doautocmd <nomodeline> set_repl_cmd FileType')
  end

  -- Open terminal to the right by default
  vim.g.neoterm_default_mod = 'vertical'

  -- Go into insert mode when terminal is opened
  vim.g.neoterm_autoinsert = 1

  -- Scroll to recent command when it is executed
  vim.g.neoterm_autoscroll = 1

  -- Don't automap keys
  pcall(vim.keymap.del, 'n', ',tt')
end)

-- later(function () add({
--   source = 'subnut/nvim-ghost.nvim',
--   checkout = 'main'
-- }) end)

later(function()
  add('MeanderingProgrammer/render-markdown.nvim')
  vim.api.nvim_set_hl(0, 'MarkdownHighlight', { bg = '#FBF719' })
  require('render-markdown').setup({
    inline_highlight = {
      enabled = true,
      highlight = 'MarkdownHighlight',
    },
  })
end)

later(function()
  local build = function(pkg)
    print('shellbot', vim.inspect(pkg.path))
    vim.system({ 'cargo', 'build', '--release' }, { cwd = pkg.path })
  end
  add({
    source = 'wincent/shellbot',
    checkout = 'wincent',
    hooks = {
      post_install = function(path)
        later(function() build(path) end)
      end,
      post_checkout = build,
    },
  })

  local has_shellbot, shellbot = pcall(require, 'chatbot')

  if has_shellbot then
    local function get_executable()
      local executable = vim.fn.split((vim.env['SHELLBOT'] or '/dev/null'), ' ')[1]
      print('executable', executable)
      if executable and vim.fn.executable(executable) == 1 then
        return executable
      else
        vim.api.nvim_echo(
          { {
            'error: $SHELLBOT does not appear to be executable',
            'ErrorMsg',
          } },
          true,
          {}
        )
      end
    end

    vim.api.nvim_create_user_command('ChatGPT', function()
      local executable = get_executable()
      if executable then shellbot.chatbot({
        OPENAI_API_KEY = vim.env.OPENAI_API_KEY,
      }) end
    end, {})

    -- Set up an autocmd to stop me from accidentally quitting vim when shellbot is
    -- the only thing running in it. I do this all the time, losing valuable state.
    vim.api.nvim_create_autocmd('QuitPre', {
      pattern = '*',
      callback = function()
        local buftype = vim.bo.buftype
        local filetype = vim.bo.filetype
        local win_count = #vim.api.nvim_tabpage_list_wins(0)

        if filetype == 'shellbot' and buftype == 'nofile' and win_count == 1 then
          vim.notify(
            '\n'
              .. '┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓\n'
              .. '┃ Use :q! if you really want to quit the last shellbot window ┃\n'
              .. '┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛\n'
              .. '\n',
            vim.log.levels.WARN
          )

          -- Will make Neovim abort the quit with:
          --
          --    E37: No write since last change
          --    E162: No write since last change for buffer "[No Name]"
          --
          vim.bo.buftype = ''
        end
      end,
    })
  else
    local print_error = function() vim.notify('error: SHELLBOT does not appear to be executable', vim.log.levels.ERROR) end
    vim.api.nvim_create_user_command('ChatGPT', print_error, {})
  end
end)

later(function()
  add({
    source = 'apple/pkl-neovim',
    hooks = { post_install = function() vim.cmd('TSInstall pkl') end },
  })
  -- Configure pkl-lsp
  vim.g.pkl_neovim = {
    start_command = { 'pkl-lsp' },
  }

  -- -- Pfad zum Mason-Binary ermitteln
  -- local mason_bin = vim.fn.stdpath('data') .. '/mason/bin/pkl-lsp'
  --
  -- -- Globale Variable für das Plugin setzen
  -- vim.g.pkl_neovim = {
  --   start_command = { mason_bin },
  --   -- Optional: Pfad zum Pkl CLI (falls ebenfalls über Mason installiert)
  --   pkl_cli_path = vim.fn.stdpath('data') .. '/mason/bin/pkl',
  -- }

  require('pkl-neovim').init()
end)

later(function()
  add({ source = 'sindrets/diffview.nvim' }, { bang = true })
  namjul.plugin.lazy('diffview.nvim', {
    afterload = function() require('diffview').setup() end,
    commands = {
      'DiffviewOpen',
      'DiffviewFileHistory',
      'DiffviewClose',
    },
    keymap = {
      { 'n', 'yod', 'DiffviewOpen', { silent = true } },
    },
  })
end)

later(function()
  add('folke/zen-mode.nvim')
  namjul.plugin.lazy('zen-mode.nvim', {
    commands = {
      'ZenMode',
    },
    keymap = {
      { 'n', '<Leader>oz', ':ZenMode', { silent = true } },
    },
  })
end)

later(function()
  add('pteroctopus/faster.nvim')
  require('faster').setup()
end)

-- add('navarasu/onedark.nvim')
-- add('rafcamlet/nvim-luapad')
-- add('folke/neodev.nvim')
-- add('rest-nvim/rest.nvim') -- http client in neovim
-- add('monaqa/dial.nvim') -- enhanced increment/decrement plugin for Neovim.
-- add('wsdjeg/vim-fetch') -- enables to process line and column jump specifications
-- add('andrewferrier/debugprint.nvim')
-- add('michaelb/sniprun', build = './install.sh')
-- add('MunifTanjim/nui.nvim')
