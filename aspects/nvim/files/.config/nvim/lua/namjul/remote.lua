local uv = vim.uv or vim.loop

local M = {}

local function state_dir()
  local base = vim.env.XDG_RUNTIME_DIR
  if not base or base == '' then base = '/tmp' end
  return base .. '/nvim-instances'
end

local function entry_path()
  return state_dir() .. '/' .. vim.fn.getpid()
end

local function focus_normal_window()
  if vim.api.nvim_win_get_config(0).relative == '' then return end
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
    if vim.api.nvim_win_get_config(win).relative == '' then
      vim.api.nvim_set_current_win(win)
      return
    end
  end
end

function M.register()
  if vim.v.servername == '' then return end
  local dir = state_dir()
  vim.fn.mkdir(dir, 'p')
  local tmp = dir .. '/.' .. vim.fn.getpid() .. '.tmp'
  vim.fn.writefile({ vim.v.servername, vim.env.TMUX_PANE or '' }, tmp)
  uv.fs_rename(tmp, entry_path())
end

function M.touch()
  if #vim.api.nvim_list_uis() == 0 then return end
  local path = entry_path()
  if uv.fs_stat(path) then
    local now = os.time()
    pcall(uv.fs_utime, path, now, now)
  else
    M.register()
  end
end

function M.unregister()
  pcall(uv.fs_unlink, entry_path())
end

function M.open(path, line, col)
  focus_normal_window()
  vim.cmd.edit(vim.fn.fnameescape(path))
  local max_line = math.max(1, vim.api.nvim_buf_line_count(0))
  local row = math.min(math.max(1, tonumber(line) or 1), max_line)
  local text = vim.api.nvim_buf_get_lines(0, row - 1, row, false)[1] or ''
  local max_col = math.max(0, #text - 1)
  local c = math.min(math.max(0, (tonumber(col) or 1) - 1), max_col)
  pcall(vim.api.nvim_win_set_cursor, 0, { row, c })
  pcall(vim.cmd, 'normal! zv')
  return 1
end

function M.open_b64(encoded_path, line, col)
  return M.open(vim.base64.decode(encoded_path), line, col)
end

return M
