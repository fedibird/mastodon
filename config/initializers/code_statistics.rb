# frozen_string_literal: true

# The stats command loads CodeStatistics before booting the application.
if defined?(Rails::CodeStatistics)
  Rails::CodeStatistics.register_directory('App Libraries', 'app/lib')
  Rails::CodeStatistics.register_directory('Presenters', 'app/presenters')
  Rails::CodeStatistics.register_directory('Services', 'app/services')
  Rails::CodeStatistics.register_directory('Validators', 'app/validators')
  Rails::CodeStatistics.register_directory('Workers', 'app/workers')
end
