# frozen_string_literal: true

module CompactRestBenchmark
  # Counts serializer constructions for one explicit measurement. The wrapper
  # exists only while a benchmark sample is running. Inherited `new` is not
  # saved as a bound method, so a child class keeps its own receiver.
  class SerializerCounter
    TARGETS = [
      'REST::StatusSerializer',
      'REST::NestedQuoteSerializer',
      'REST::AccountSerializer',
      'REST::RelationshipSerializer',
    ].freeze

    def initialize
      @counts = Hash.new(0)
      @saved = []
    end

    def counts
      @counts.dup
    end

    def enable
      disable if @saved.any?
      @counts.clear
      @saved = TARGETS.map { |name| capture(name.constantize) }
      @saved.each { |entry| install(entry) }
    end

    def disable
      @saved.each { |entry| restore(entry) }
      @saved = []
    end

    private

    def capture(klass)
      singleton = klass.singleton_class
      defined_here = singleton.instance_methods(false).include?(:new)
      {
        klass: klass,
        defined_here: defined_here,
        visibility: visibility(singleton),
        unbound: klass.method(:new).unbind,
      }
    end

    def visibility(singleton)
      return :private if singleton.private_method_defined?(:new)
      return :protected if singleton.protected_method_defined?(:new)

      :public
    end

    def install(entry)
      unbound = entry[:unbound]
      counter = @counts
      entry[:klass].define_singleton_method(:new) do |*args, **kwargs, &block|
        counter[name] += 1
        if kwargs.empty?
          unbound.bind_call(self, *args, &block)
        else
          unbound.bind_call(self, *args, **kwargs, &block)
        end
      end
    end

    def restore(entry)
      singleton = entry[:klass].singleton_class
      if entry[:defined_here]
        unbound = entry[:unbound]
        singleton.class_eval { define_method(:new, unbound) }
        singleton.send(entry[:visibility], :new) unless entry[:visibility] == :public
      elsif singleton.instance_methods(false).include?(:new)
        singleton.send(:remove_method, :new)
      end
    end
  end
end
